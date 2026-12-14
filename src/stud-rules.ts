import type { Store } from './db.ts';
import { one } from './db.ts';

export function ruleUsesSealedStudSet(db: Store, rule: { part_id: string | null; rule_kind?: string | null }): boolean {
  if (rule.rule_kind === 'sealed_stud_set') return true;
  if (!rule.part_id) return false;
  const part = one<{ kit_kind: string }>(db, 'SELECT kit_kind FROM parts WHERE id = ?', [rule.part_id]);
  if (!part) return true;
  return part.kit_kind !== 'none';
}
