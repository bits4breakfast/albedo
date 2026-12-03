/**
 * deleteTask with foreign keys ON, as the app runs them (#470).
 *
 * sqlx turns `foreign_keys` on for every connection tauri-plugin-sql opens, so
 * a task row cannot be deleted while any row still references it. A task with
 * a reminder could not be deleted: the dialog stayed open and nothing
 * happened. These tests seed a row in EVERY column the schema declares as
 * referencing `tasks(id)` -- read from the schema, not from a list -- so a new
 * table that references tasks fails here until deleteTask handles it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from './testkit';

const harness = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: async () => harness.db } }));

import { archiveTask, createTask, deleteTask, getTask, resetDb, TASK_REFERENCES } from './index';
import { getReminder, insertReminder, setCardTask } from './reminders';

let db: TestDb;
/** Placeholders differ per row, so unique indexes never collide. */
let seq = 0;
beforeEach(() => {
  resetDb();
  db = createTestDb();
  harness.db = db;
});

const record = {
  projectId: null, text: 'check the import', dueAt: 1, createdBy: 'user' as const,
  sessionId: null, transcriptPath: null, repoPath: '/repo', worktreePath: '/wt', branch: 'b',
  headSha: null, brief: null,
};

async function newTask(title = 't'): Promise<number> {
  const t = await createTask({
    title, projectId: null, repoPath: '/repo', baseBranch: 'main', branch: `b-${title}`,
    worktreePath: `/wt/${title}`, ownsWorktree: true, createdBranch: true, kind: 'work',
  });
  return t.id;
}

/** Every `table.column` whose foreign key points at tasks, read from the schema. */
function referencesToTasks(): { table: string; column: string }[] {
  const tables = db.raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as { name: string }[];
  const out: { table: string; column: string }[] = [];
  for (const { name } of tables) {
    const fks = db.raw.prepare(`PRAGMA foreign_key_list(${JSON.stringify(name)})`).all() as {
      table: string;
      from: string;
    }[];
    for (const fk of fks) if (fk.table === 'tasks') out.push({ table: name, column: fk.from });
  }
  return out;
}

/**
 * Insert a row into `table` with `column` = taskId: every other NOT NULL
 * column without a default gets a placeholder of its type (unique per row), every other
 * foreign key is left NULL.
 */
function seedReferencing(table: string, column: string, taskId: number): void {
  const cols = db.raw.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
  }[];
  const fkCols = new Set(
    (db.raw.prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`).all() as { from: string }[]).map((f) => f.from),
  );
  const names: string[] = [];
  const values: unknown[] = [];
  for (const c of cols) {
    if (c.name === column) {
      names.push(c.name);
      values.push(taskId);
    } else if (fkCols.has(c.name)) {
      if (c.notnull) {
        // A required reference to a task: point it at the same task.
        names.push(c.name);
        values.push(taskId);
      }
    } else if (c.notnull && c.dflt_value === null && c.pk === 0) {
      names.push(c.name);
      seq += 1;
      values.push(/INT/i.test(c.type) ? seq : `x${seq}`);
    }
  }
  db.raw
    .prepare(`INSERT INTO ${JSON.stringify(table)} (${names.map((n) => JSON.stringify(n)).join(', ')})
              VALUES (${names.map(() => '?').join(', ')})`)
    .run(...(values as never[]));
}

describe('deleteTask with foreign keys enforced', () => {
  it('the harness enforces foreign keys, as the app does', async () => {
    expect(db.raw.pragma('foreign_keys', { simple: true })).toBe(1);
    const id = await newTask();
    seedReferencing('reminders', 'task_id', id);
    expect(() => db.raw.prepare('DELETE FROM tasks WHERE id = ?').run(id)).toThrow(/FOREIGN KEY/);
  });

  it('TASK_REFERENCES names every column that references tasks', () => {
    const found = referencesToTasks().map((r) => `${r.table}.${r.column}`).sort();
    expect(found).toEqual([...TASK_REFERENCES].sort());
  });

  it('deletes a task referenced from every such column, and those rows go with it', async () => {
    const id = await newTask('doomed');
    const keep = await newTask('kept');
    const refs = referencesToTasks();
    expect(refs.length).toBeGreaterThan(0);
    for (const { table, column } of refs) {
      seedReferencing(table, column, id);
      seedReferencing(table, column, keep);
    }

    await deleteTask(id);

    expect(await getTask(id)).toBeNull();
    expect(await getTask(keep)).not.toBeNull();
    for (const { table, column } of refs) {
      const n = (q: number) =>
        (db.raw.prepare(`SELECT COUNT(*) c FROM ${JSON.stringify(table)} WHERE ${JSON.stringify(column)} = ?`).get(q) as {
          c: number;
        }).c;
      expect(n(id), `${table}.${column}`).toBe(0);
      expect(n(keep), `${table}.${column} of another task`).toBeGreaterThan(0);
    }
  });

  it('deletes a task with a reminder set on it, and the reminder goes with it (#470)', async () => {
    const id = await newTask('with-reminder');
    const other = await newTask('other');
    const own = await insertReminder({ ...record, taskId: id });
    const untouched = await insertReminder({ ...record, taskId: other });

    await deleteTask(id);

    expect(await getTask(id)).toBeNull();
    expect(await getReminder(own.id)).toBeNull();
    expect(await getReminder(untouched.id)).toMatchObject({ taskId: other, cardTaskId: null });
  });

  it("keeps another task's reminder whose card it showed, without the card", async () => {
    const x = await newTask('x');
    const y = await newTask('y');
    const r = await insertReminder({ ...record, taskId: y });
    await setCardTask(r.id, x); // delivered into x

    await deleteTask(x);

    expect(await getTask(x)).toBeNull();
    expect(await getReminder(r.id)).toMatchObject({ taskId: y, cardTaskId: null });
  });

  it('archiving keeps the task row and its reminders', async () => {
    const id = await newTask('archived');
    seedReferencing('reminders', 'task_id', id);
    await archiveTask(id);
    expect((await getTask(id))?.status).toBe('archived');
    expect(db.raw.prepare('SELECT COUNT(*) c FROM reminders WHERE task_id = ?').get(id)).toEqual({ c: 1 });
  });
});
