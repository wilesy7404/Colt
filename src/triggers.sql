-- History tables are append-only during normal operation.
-- Backup restore drops these triggers, replaces rows, then recreates them.

CREATE TRIGGER components_no_delete
BEFORE DELETE ON components
BEGIN
  SELECT RAISE(ABORT, 'component history cannot be deleted');
END;

CREATE TRIGGER installations_no_delete
BEFORE DELETE ON installations
BEGIN
  SELECT RAISE(ABORT, 'installation history cannot be deleted');
END;

CREATE TRIGGER removals_no_delete
BEFORE DELETE ON removals
BEGIN
  SELECT RAISE(ABORT, 'removal history cannot be deleted');
END;

CREATE TRIGGER baselines_no_delete
BEFORE DELETE ON service_baselines
BEGIN
  SELECT RAISE(ABORT, 'service baselines cannot be deleted');
END;

CREATE TRIGGER stock_movements_no_delete
BEFORE DELETE ON stock_movements
BEGIN
  SELECT RAISE(ABORT, 'stock movements cannot be deleted');
END;

CREATE TRIGGER stock_movements_append_only
BEFORE UPDATE ON stock_movements
BEGIN
  SELECT RAISE(ABORT, 'stock movements are append-only');
END;

CREATE TRIGGER inspections_no_delete
BEFORE DELETE ON inspections
BEGIN
  SELECT RAISE(ABORT, 'inspection history cannot be deleted');
END;

CREATE TRIGGER inspection_resolutions_no_delete
BEFORE DELETE ON inspection_resolutions
BEGIN
  SELECT RAISE(ABORT, 'inspection resolutions cannot be deleted');
END;

CREATE TRIGGER inspection_resolutions_no_update
BEFORE UPDATE ON inspection_resolutions
BEGIN
  SELECT RAISE(ABORT, 'inspection resolutions are immutable');
END;

CREATE TRIGGER audit_no_delete
BEFORE DELETE ON audit_records
BEGIN
  SELECT RAISE(ABORT, 'audit history cannot be deleted');
END;

CREATE TRIGGER audit_no_update
BEFORE UPDATE ON audit_records
BEGIN
  SELECT RAISE(ABORT, 'audit history cannot be altered');
END;

CREATE TRIGGER sessions_no_delete
BEFORE DELETE ON sessions
BEGIN
  SELECT RAISE(ABORT, 'usage history cannot be deleted');
END;

CREATE TRIGGER sessions_append_only
BEFORE UPDATE ON sessions
BEGIN
  SELECT RAISE(ABORT, 'usage history cannot be changed');
END;

CREATE TRIGGER defects_no_delete
BEFORE DELETE ON defects
BEGIN
  SELECT RAISE(ABORT, 'defect history cannot be deleted');
END;

CREATE TRIGGER checklist_templates_no_delete
BEFORE DELETE ON checklist_templates
BEGIN
  SELECT RAISE(ABORT, 'checklist templates cannot be deleted');
END;

CREATE TRIGGER checklist_template_items_no_delete
BEFORE DELETE ON checklist_template_items
BEGIN
  SELECT RAISE(ABORT, 'checklist template items cannot be deleted');
END;

CREATE TRIGGER checklist_runs_no_delete
BEFORE DELETE ON checklist_runs
BEGIN
  SELECT RAISE(ABORT, 'checklist runs cannot be deleted');
END;

CREATE TRIGGER checklist_run_items_no_delete
BEFORE DELETE ON checklist_run_items
BEGIN
  SELECT RAISE(ABORT, 'checklist results cannot be deleted');
END;

CREATE TRIGGER checklist_run_events_no_delete
BEFORE DELETE ON checklist_run_events
BEGIN
  SELECT RAISE(ABORT, 'checklist run history cannot be deleted');
END;

CREATE TRIGGER checklist_run_events_append_only
BEFORE UPDATE ON checklist_run_events
BEGIN
  SELECT RAISE(ABORT, 'checklist run history is append-only');
END;

CREATE TRIGGER top_ups_no_delete
BEFORE DELETE ON top_ups
BEGIN
  SELECT RAISE(ABORT, 'top-up history cannot be deleted');
END;

CREATE TRIGGER top_ups_append_only
BEFORE UPDATE ON top_ups
BEGIN
  SELECT RAISE(ABORT, 'top-up history is append-only');
END;

-- Migrated databases cannot gain a CHECK via ALTER TABLE. These triggers are the same
-- allowed values as the CREATE TABLE check on a fresh database.
CREATE TRIGGER rule_kind_allowed
BEFORE INSERT ON maintenance_rules
FOR EACH ROW
WHEN NEW.rule_kind NOT IN ('vehicle', 'sealed_stud_set')
BEGIN
  SELECT RAISE(ABORT, 'rule_kind must be vehicle or sealed_stud_set');
END;

CREATE TRIGGER rule_kind_allowed_update
BEFORE UPDATE OF rule_kind ON maintenance_rules
FOR EACH ROW
WHEN NEW.rule_kind NOT IN ('vehicle', 'sealed_stud_set')
BEGIN
  SELECT RAISE(ABORT, 'rule_kind must be vehicle or sealed_stud_set');
END;

-- New categories cannot relabel a sealed stud set. Stud bags keep kit_kind.
CREATE TRIGGER parts_tracking_matches_category
BEFORE UPDATE OF category_id, tracking_class ON parts
FOR EACH ROW
WHEN NEW.category_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'sealed stud sets keep the existing kit rules')
  WHERE OLD.kit_kind = 'sealed_stud_set';

  SELECT RAISE(ABORT, 'part tracking class does not match its category')
  WHERE NEW.tracking_class IS NULL
    OR NEW.tracking_class NOT IN ('counted', 'bulk', 'serialized')
    OR (
      (SELECT tracking_class FROM component_categories WHERE id = NEW.category_id) IS NOT NULL
      AND NEW.tracking_class != (SELECT tracking_class FROM component_categories WHERE id = NEW.category_id)
    );
END;

CREATE TRIGGER transactions_committed_immutable
BEFORE UPDATE OF status ON maintenance_transactions
FOR EACH ROW
WHEN OLD.status = 'committed' AND NEW.status != 'committed'
BEGIN
  SELECT RAISE(ABORT, 'committed maintenance transactions are immutable');
END;

-- Studs cannot move from one sealed set to another.
CREATE TRIGGER components_kit_immutable
BEFORE UPDATE OF kit_id ON components
FOR EACH ROW
WHEN OLD.kit_id IS NOT NEW.kit_id
BEGIN
  SELECT RAISE(ABORT, 'component kit identity is immutable and studs cannot move between sets');
END;

CREATE TRIGGER components_reject_stud_pieces
BEFORE INSERT ON components
FOR EACH ROW
WHEN (SELECT kit_kind FROM parts WHERE id = NEW.part_id) = 'sealed_stud_set'
BEGIN
  SELECT RAISE(ABORT, 'sealed stud bags have no per-stud rows');
END;

CREATE TRIGGER components_match_kit
BEFORE INSERT ON components
FOR EACH ROW
WHEN NEW.kit_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'component part does not match the sealed set part')
  WHERE NEW.part_id IS NOT (SELECT part_id FROM kits WHERE id = NEW.kit_id);

  SELECT RAISE(ABORT, 'sealed set is full; refusing to add or mix studs into this set')
  WHERE (
    SELECT COUNT(*) FROM components WHERE kit_id = NEW.kit_id
  ) >= COALESCE((
    SELECT p.sealed_set_size
    FROM kits k
    JOIN parts p ON p.id = k.part_id
    WHERE k.id = NEW.kit_id
  ), 0);
END;

CREATE TRIGGER components_require_kit_for_sealed_parts
BEFORE INSERT ON components
FOR EACH ROW
WHEN NEW.kit_id IS NULL
  AND (SELECT sealed_set_size FROM parts WHERE id = NEW.part_id) IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'sealed-set parts cannot be stored as loose untracked components');
END;

CREATE TRIGGER baselines_require_committed
BEFORE INSERT ON service_baselines
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'service baseline requires a committed maintenance transaction')
  WHERE (SELECT status FROM maintenance_transactions WHERE id = NEW.established_by_transaction_id) IS NOT 'committed';
END;

CREATE TRIGGER consume_requires_committed
BEFORE INSERT ON stock_movements
FOR EACH ROW
WHEN NEW.movement_type = 'consume'
BEGIN
  SELECT RAISE(ABORT, 'stock consume requires a committed maintenance transaction')
  WHERE NEW.maintenance_transaction_id IS NULL
    OR (SELECT status FROM maintenance_transactions WHERE id = NEW.maintenance_transaction_id) IS NOT 'committed';
END;

CREATE TRIGGER spec_values_no_delete
BEFORE DELETE ON spec_values
BEGIN
  SELECT RAISE(ABORT, 'spec value history cannot be deleted');
END;

CREATE TRIGGER spec_values_no_update
BEFORE UPDATE ON spec_values
BEGIN
  SELECT RAISE(ABORT, 'spec value revisions are immutable');
END;

CREATE TRIGGER stock_no_silent_negative
BEFORE INSERT ON stock_movements
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'stock would go negative')
  WHERE COALESCE((SELECT SUM(quantity_delta) FROM stock_movements WHERE part_id = NEW.part_id), 0) + NEW.quantity_delta < 0;
END;

-- The old authorized-negative flag cannot be set. There is no exception path.
CREATE TRIGGER stock_no_negative_exception
BEFORE INSERT ON stock_movements
FOR EACH ROW
WHEN NEW.authorized_negative_exception != 0
BEGIN
  SELECT RAISE(ABORT, 'negative stock exception is not allowed');
END;

CREATE TRIGGER stock_reject_sealed_return
BEFORE INSERT ON stock_movements
FOR EACH ROW
WHEN NEW.movement_type = 'return'
  AND (
    NEW.kit_id IS NOT NULL
    OR (SELECT kit_kind FROM parts WHERE id = NEW.part_id) = 'sealed_stud_set'
  )
BEGIN
  SELECT RAISE(ABORT, 'a sealed kit cannot be returned');
END;

CREATE TRIGGER stock_reject_bad_return
BEFORE INSERT ON stock_movements
FOR EACH ROW
WHEN NEW.movement_type = 'return'
BEGIN
  SELECT RAISE(ABORT, 'return reference is missing')
  WHERE NEW.related_movement_id IS NULL
    OR (SELECT movement_type FROM stock_movements WHERE id = NEW.related_movement_id) IS NOT 'consume'
    OR length(trim(COALESCE(NEW.reason_code, ''))) = 0
    OR length(trim(COALESCE(NEW.reason_text, ''))) = 0
    OR NEW.quantity_delta <= 0;

  SELECT RAISE(ABORT, 'over return')
  WHERE NEW.quantity_delta > -1 * (SELECT quantity_delta FROM stock_movements WHERE id = NEW.related_movement_id)
    - COALESCE((
      SELECT SUM(quantity_delta) FROM stock_movements
      WHERE movement_type = 'return' AND related_movement_id = NEW.related_movement_id
    ), 0);

  SELECT RAISE(ABORT, 'double return')
  WHERE NEW.stock_unit_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM stock_movements
      WHERE movement_type = 'return'
        AND (
          related_movement_id = NEW.related_movement_id
          OR (NEW.related_stock_event_id IS NOT NULL AND related_stock_event_id = NEW.related_stock_event_id)
        )
    );
END;

CREATE TRIGGER stock_reject_bad_correction
BEFORE INSERT ON stock_movements
FOR EACH ROW
WHEN NEW.reason_code = 'consume_correction'
BEGIN
  SELECT RAISE(ABORT, 'consume correction is not allowed')
  WHERE NEW.movement_type != 'adjust'
    OR NEW.related_movement_id IS NULL
    OR NEW.related_stock_event_id IS NOT NULL
    OR length(trim(COALESCE(NEW.reason_text, ''))) = 0
    OR (SELECT role FROM users WHERE id = NEW.actor_user_id) IS NOT 'administrator'
    OR (SELECT movement_type FROM stock_movements WHERE id = NEW.related_movement_id) IS NOT 'consume'
    OR (SELECT kit_id FROM stock_movements WHERE id = NEW.related_movement_id) IS NOT NEW.kit_id
    OR (SELECT kit_kind FROM parts WHERE id = NEW.part_id) IS NOT 'sealed_stud_set'
    OR NEW.quantity_delta != -1 * (SELECT quantity_delta FROM stock_movements WHERE id = NEW.related_movement_id)
    OR EXISTS (
      SELECT 1 FROM stock_movements
      WHERE reason_code = 'consume_correction' AND kit_id = NEW.kit_id
    )
    OR (SELECT status FROM kits WHERE id = NEW.kit_id) IS NOT 'consumed'
    OR EXISTS (
      SELECT 1 FROM stock_movements later
      WHERE later.kit_id = NEW.kit_id
        AND later.id != NEW.related_movement_id
        AND later.movement_type != 'receive'
        AND later.created_at >= (SELECT created_at FROM stock_movements WHERE id = NEW.related_movement_id)
    )
    OR EXISTS (
      SELECT 1 FROM stock_events
      WHERE kit_id = NEW.kit_id AND event_kind = 'installation'
    )
    OR EXISTS (
      SELECT 1 FROM installations WHERE kit_id = NEW.kit_id
    )
    OR EXISTS (
      SELECT 1 FROM installations i
      JOIN components c ON c.id = i.component_id
      WHERE c.kit_id = NEW.kit_id
    );
END;

CREATE TRIGGER stock_units_no_delete
BEFORE DELETE ON stock_units
BEGIN
  SELECT RAISE(ABORT, 'stock unit identity cannot be deleted');
END;

CREATE TRIGGER stock_units_identity_immutable
BEFORE UPDATE OF id, part_id, tracking_class ON stock_units
BEGIN
  SELECT RAISE(ABORT, 'stock unit identity is immutable');
END;

CREATE TRIGGER stock_events_no_delete
BEFORE DELETE ON stock_events
BEGIN
  SELECT RAISE(ABORT, 'stock events cannot be deleted');
END;

CREATE TRIGGER stock_events_no_update
BEFORE UPDATE ON stock_events
BEGIN
  SELECT RAISE(ABORT, 'stock events are append-only');
END;
