import type { DatabaseSync } from 'node:sqlite';
import { ensure } from './errors';

const initial = `
PRAGMA application_id=1229869907;
CREATE TABLE identity(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  installation TEXT NOT NULL CHECK(length(installation)=32)
) STRICT;
INSERT INTO identity VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE scope(
  sid INTEGER PRIMARY KEY,
  local_project TEXT NOT NULL, site TEXT NOT NULL,
  jira_project TEXT NOT NULL CHECK(length(jira_project) BETWEEN 1 AND 32
    AND jira_project NOT GLOB '*[^0-9]*'),
  connection_id TEXT NOT NULL, scope_rev TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch>=0),
  UNIQUE(local_project,site,jira_project,connection_id,scope_rev)
) STRICT;
CREATE TABLE meeting(
  sid INTEGER NOT NULL REFERENCES scope(sid), mid TEXT NOT NULL,
  created_ms INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 0 CHECK(rev>=0),
  edit_rev INTEGER NOT NULL DEFAULT 0 CHECK(edit_rev>=0),
  PRIMARY KEY(sid,mid), UNIQUE(sid,mid,created_ms)
) STRICT;
CREATE INDEX meeting_delete ON meeting(mid,sid);
CREATE INDEX meeting_period ON meeting(sid,created_ms,mid);
CREATE TABLE attempt(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sid INTEGER NOT NULL, mid TEXT NOT NULL, run TEXT NOT NULL UNIQUE,
  input_hash TEXT NOT NULL, transcript_ver TEXT NOT NULL, profile_hash TEXT NOT NULL,
  base_edit INTEGER NOT NULL, started_ms INTEGER NOT NULL, ended_ms INTEGER,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','cancelled','interrupted')),
  error TEXT CHECK(error IN ('invalid','stale','denied','io','space','timeout','unknown')),
  CHECK((status='running')=(ended_ms IS NULL)),
  CHECK(error IS NULL OR status IN ('failed','cancelled','interrupted')),
  UNIQUE(sid,mid,seq), UNIQUE(sid,mid,run),
  FOREIGN KEY(sid,mid) REFERENCES meeting ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX one_running ON attempt(sid,mid) WHERE status='running';
CREATE INDEX latest ON attempt(sid,mid,seq DESC);
CREATE TABLE result(
  sid INTEGER NOT NULL, mid TEXT NOT NULL, seq INTEGER NOT NULL UNIQUE,
  created_ms INTEGER NOT NULL, saved_ms INTEGER NOT NULL,
  extractor TEXT NOT NULL, prompt_hash TEXT NOT NULL, model TEXT NOT NULL,
  params_hash TEXT NOT NULL, destination_hash TEXT NOT NULL, sources_hash TEXT NOT NULL,
  coverage TEXT NOT NULL CHECK(coverage IN ('complete','partial')),
  output_hash TEXT NOT NULL, format INTEGER NOT NULL CHECK(format=1),
  PRIMARY KEY(sid,mid), UNIQUE(sid,mid,created_ms),
  FOREIGN KEY(sid,mid,seq) REFERENCES attempt(sid,mid,seq) ON DELETE CASCADE,
  FOREIGN KEY(sid,mid,created_ms) REFERENCES meeting(sid,mid,created_ms) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER result_success BEFORE INSERT ON result
WHEN NOT EXISTS(SELECT 1 FROM attempt WHERE seq=NEW.seq AND sid=NEW.sid
  AND mid=NEW.mid AND status='succeeded')
BEGIN SELECT RAISE(ABORT,'invalid attempt'); END;
CREATE TRIGGER terminal_attempt BEFORE UPDATE ON attempt WHEN OLD.status<>'running'
BEGIN SELECT RAISE(ABORT,'terminal attempt'); END;
CREATE TRIGGER immutable_result BEFORE UPDATE ON result
BEGIN SELECT RAISE(ABORT,'replace result'); END;
CREATE TABLE mention(
  sid INTEGER NOT NULL, mid TEXT NOT NULL, ref TEXT NOT NULL, created_ms INTEGER NOT NULL,
  anchor TEXT NOT NULL, spelling TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('transcript','screen','summary')),
  role TEXT NOT NULL CHECK(role IN ('mention','display','discussion')),
  locator TEXT NOT NULL CHECK(json_valid(locator)),
  link TEXT NOT NULL CHECK(link IN ('candidate','ambiguous','verified','rejected')),
  issue_id TEXT, verified_key TEXT, checked_ms INTEGER,
  method TEXT NOT NULL CHECK(method IN ('hint','manual','direct')),
  original_link TEXT NOT NULL CHECK(json_valid(original_link)),
  CHECK(issue_id IS NULL OR (length(issue_id) BETWEEN 1 AND 32 AND issue_id NOT GLOB '*[^0-9]*')),
  CHECK((link='verified' AND issue_id IS NOT NULL AND verified_key IS NOT NULL
         AND checked_ms IS NOT NULL AND method<>'hint')
     OR (link<>'verified' AND issue_id IS NULL AND verified_key IS NULL AND checked_ms IS NULL)),
  CHECK(role<>'discussion' OR channel='transcript'),
  PRIMARY KEY(sid,mid,ref), UNIQUE(sid,mid,anchor),
  FOREIGN KEY(sid,mid,created_ms) REFERENCES result(sid,mid,created_ms) ON DELETE CASCADE
) STRICT;
CREATE INDEX by_issue ON mention(sid,issue_id,created_ms,mid,ref) WHERE link='verified';
CREATE INDEX review_links ON mention(sid,link,spelling,mid);
CREATE VIEW issue AS SELECT DISTINCT sid,issue_id FROM mention WHERE link='verified';
CREATE VIEW issue_alias AS
  SELECT sid,issue_id,spelling,verified_key,created_ms,mid,ref,checked_ms
  FROM mention WHERE link='verified';
CREATE TABLE observation(
  sid INTEGER NOT NULL, mid TEXT NOT NULL, oid TEXT NOT NULL, ref TEXT NOT NULL,
  anchor TEXT NOT NULL, dedup TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('blocker','dependency','decision','risk',
    'requirement_change','clarification','progress','resolution','open_question','action_item','other')),
  body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 4096),
  certainty TEXT NOT NULL CHECK(certainty IN ('reported','possible','unclear')),
  origin TEXT NOT NULL CHECK(origin IN ('rule','model','manual','synthetic')),
  category TEXT, state TEXT CHECK(state IN ('active','resolved','unknown')),
  episode_id TEXT, event_ms INTEGER, event_basis TEXT,
  spoken_ms INTEGER, review INTEGER NOT NULL CHECK(review IN (0,1)),
  original_fact TEXT NOT NULL CHECK(json_valid(original_fact)),
  CHECK((event_ms IS NULL AND event_basis IS NULL) OR
        (event_ms IS NOT NULL AND event_basis IS NOT NULL AND length(trim(event_basis))>0)),
  PRIMARY KEY(sid,mid,oid), UNIQUE(sid,mid,dedup), UNIQUE(sid,mid,anchor),
  FOREIGN KEY(sid,mid,ref) REFERENCES mention ON DELETE CASCADE
) STRICT;
CREATE INDEX by_mention ON observation(sid,mid,ref,oid);
CREATE INDEX by_type ON observation(sid,kind,mid,oid);
CREATE TABLE evidence(
  sid INTEGER NOT NULL, mid TEXT NOT NULL, oid TEXT NOT NULL,
  pos INTEGER NOT NULL CHECK(pos BETWEEN 0 AND 7),
  span_hash TEXT NOT NULL, quote TEXT NOT NULL CHECK(length(trim(quote)) BETWEEN 1 AND 1024),
  segment INTEGER CHECK(segment>=0), first_char INTEGER NOT NULL CHECK(first_char>=0),
  end_char INTEGER NOT NULL CHECK(end_char>first_char),
  audio_id TEXT, start_ms INTEGER, end_ms INTEGER, audio_start_ms INTEGER,
  CHECK((start_ms IS NULL AND end_ms IS NULL AND audio_start_ms IS NULL) OR
        (segment IS NOT NULL AND start_ms IS NOT NULL AND end_ms IS NOT NULL
         AND start_ms>=0 AND end_ms>=start_ms)),
  PRIMARY KEY(sid,mid,oid,pos), UNIQUE(sid,mid,oid,span_hash),
  FOREIGN KEY(sid,mid,oid) REFERENCES observation ON DELETE CASCADE
) STRICT;
CREATE TABLE correction(
  sid INTEGER NOT NULL, mid TEXT NOT NULL, cid TEXT NOT NULL,
  target TEXT NOT NULL CHECK(target IN ('link','fact')),
  anchor TEXT NOT NULL, base_run TEXT NOT NULL, transcript_ver TEXT NOT NULL,
  edit_rev INTEGER NOT NULL CHECK(edit_rev>0), edited_ms INTEGER NOT NULL,
  issue_context TEXT CHECK(issue_context IS NULL OR (length(issue_context) BETWEEN 1 AND 32
    AND issue_context NOT GLOB '*[^0-9]*')),
  reassigned INTEGER NOT NULL CHECK(reassigned IN (0,1)),
  patch TEXT NOT NULL CHECK(json_valid(patch)),
  disposition TEXT NOT NULL CHECK(disposition IN ('applied','pending','superseded')),
  PRIMARY KEY(sid,mid,cid), UNIQUE(sid,mid,edit_rev),
  FOREIGN KEY(sid,mid) REFERENCES meeting ON DELETE CASCADE,
  FOREIGN KEY(sid,mid,base_run) REFERENCES attempt(sid,mid,run)
) STRICT;
CREATE UNIQUE INDEX active_patch ON correction(sid,mid,target,anchor)
  WHERE disposition<>'superseded';
CREATE INDEX pending ON correction(sid,mid,target) WHERE disposition='pending';
CREATE INDEX patch_run ON correction(sid,mid,base_run);
`;

const objects = new Map([...initial.matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER|VIEW) (\w+)[^]*?(?=;\n)/g)]
    .map(([sql, name]) => [name, sql]));
const indexes = [...objects].filter(([, sql]) => /^CREATE (UNIQUE )?INDEX/.test(sql));

export function verifySchema(db: DatabaseSync, repair = false) {
    const expected = new Map(objects);
    for (const { name, sql } of db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all()) {
        ensure(typeof name === 'string' && expected.get(name) === sql, 'corrupt');
        expected.delete(name);
    }
    for (const [name, sql] of indexes) {
        if (expected.delete(name)) {
            ensure(repair, 'corrupt');
            db.exec(sql);
        }
    }
    ensure(!expected.size, 'corrupt');
}

export function integrity(db: DatabaseSync) {
    ensure(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
        !db.prepare('PRAGMA foreign_key_check').get(), 'corrupt');
    return { integrity: 'ok', schema: 1 } as const;
}

export function rebuild(db: DatabaseSync) {
    verifySchema(db, true);
    for (const [name] of indexes) db.exec('REINDEX ' + name);
    return integrity(db);
}

export function transaction<T>(db: DatabaseSync, body: () => T, admit?: () => void): T {
    db.exec('BEGIN IMMEDIATE');
    let committing = false;
    try {
        const value = body();
        admit?.();
        committing = true;
        db.exec('COMMIT');
        return value;
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* SQLite can roll back automatically on FULL. */ }
        ensure(!committing, 'uncertain');
        throw error;
    }
}

export function configure(db: DatabaseSync, creating: boolean, repair: boolean) {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=250; PRAGMA foreign_keys=ON');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    const app = db.prepare('PRAGMA application_id').get()?.application_id;
    ensure(app === (creating ? 0 : 1229869907), 'corrupt');
    ensure(version === (creating ? 0 : 1), Number(version) > 1 ? 'unsupported' : 'corrupt');
    if (!creating && !repair) verifySchema(db);
    ensure(db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete', 'unsupported');
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON');
    for (const [name, value] of Object.entries({ synchronous: 3, secure_delete: 1, foreign_keys: 1, trusted_schema: 0 }))
        ensure(db.prepare('PRAGMA ' + name).get()?.[name] === value, 'unsupported');
    // Version zero is valid only on the file created with O_EXCL in this call.
    if (creating) transaction(db, () => {
        db.exec(initial);
        verifySchema(db);
        integrity(db);
        db.exec('PRAGMA user_version=1');
    });
    const installation = db.prepare('SELECT installation FROM identity WHERE singleton=1').get()?.installation;
    ensure(typeof installation === 'string' && /^[0-9a-f]{32}$/.test(installation), 'corrupt');
    return installation;
}
