import type { EntityManager } from 'typeorm';
import { User } from '../database/entities/user.entity';

const quoteIdentifier = (value: string) => `"${value.replace(/"/g, '""')}"`;

export async function removeUnusedUser(
  manager: EntityManager,
  userId: string,
): Promise<boolean> {
  // Include non-FK history references such as audit actor IDs; never cascade-delete history.
  const columns: Array<{
    table_schema: string;
    table_name: string;
    column_name: string;
  }> = await manager.query(`
    SELECT c.table_schema, c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = current_schema() AND c.udt_name = 'uuid'
      AND t.table_type = 'BASE TABLE' AND c.table_name <> 'users'
    UNION
    SELECT ns.nspname, referenced_table.relname, field.attname
    FROM pg_constraint fk
    JOIN pg_class referenced_table ON referenced_table.oid = fk.conrelid
    JOIN pg_namespace ns ON ns.oid = referenced_table.relnamespace
    JOIN LATERAL unnest(fk.conkey) AS key(column_number) ON true
    JOIN pg_attribute field ON field.attrelid = fk.conrelid AND field.attnum = key.column_number
    WHERE fk.contype = 'f' AND fk.confrelid = 'users'::regclass
  `);
  if (!columns.length) return false;
  const checks = columns.map(
    (column) =>
      `EXISTS (SELECT 1 FROM ${quoteIdentifier(column.table_schema)}.${quoteIdentifier(column.table_name)} WHERE ${quoteIdentifier(column.column_name)} = $1)`,
  );
  const [result]: Array<{ referenced: boolean }> = await manager.query(
    `SELECT ${checks.join(' OR ')} AS referenced`,
    [userId],
  );
  if (result.referenced) return false;
  return (
    (await manager.getRepository(User).delete({ id: userId })).affected === 1
  );
}
