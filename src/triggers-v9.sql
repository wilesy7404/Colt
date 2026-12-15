CREATE TRIGGER vehicle_nodes_no_delete
BEFORE DELETE ON vehicle_nodes
BEGIN
  SELECT RAISE(ABORT, 'vehicle nodes cannot be deleted');
END;

CREATE TRIGGER vehicle_nodes_stable_key_immutable
BEFORE UPDATE OF stable_key ON vehicle_nodes
FOR EACH ROW
WHEN NEW.stable_key IS NOT OLD.stable_key
BEGIN
  SELECT RAISE(ABORT, 'vehicle node stable_key is immutable');
END;

CREATE TRIGGER vehicle_nodes_vehicle_immutable
BEFORE UPDATE OF vehicle_id ON vehicle_nodes
FOR EACH ROW
WHEN NEW.vehicle_id IS NOT OLD.vehicle_id
BEGIN
  SELECT RAISE(ABORT, 'vehicle node vehicle_id is immutable');
END;

CREATE TRIGGER vehicle_nodes_retire_once
BEFORE UPDATE OF retired_at ON vehicle_nodes
FOR EACH ROW
WHEN OLD.retired_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a vehicle node is retired only once');
END;

CREATE TRIGGER vehicle_nodes_parent_guard_insert
BEFORE INSERT ON vehicle_nodes
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'vehicle node parent does not exist')
  WHERE NEW.parent_id IS NOT NULL
    AND (SELECT id FROM vehicle_nodes WHERE id = NEW.parent_id) IS NULL;

  SELECT RAISE(ABORT, 'vehicle node parent is a different vehicle')
  WHERE NEW.parent_id IS NOT NULL
    AND (SELECT vehicle_id FROM vehicle_nodes WHERE id = NEW.parent_id) IS NOT NEW.vehicle_id;

  SELECT RAISE(ABORT, 'vehicle node parent is retired')
  WHERE NEW.parent_id IS NOT NULL
    AND (SELECT retired_at FROM vehicle_nodes WHERE id = NEW.parent_id) IS NOT NULL;

  SELECT RAISE(ABORT, 'vehicle node parent would cycle')
  WHERE NEW.parent_id IS NOT NULL
    AND EXISTS (
      WITH RECURSIVE down(id) AS (
        SELECT NEW.id
        UNION ALL
        SELECT child.id
        FROM vehicle_nodes AS child
        JOIN down ON child.parent_id = down.id
      )
      SELECT 1 FROM down WHERE id = NEW.parent_id
    );

  SELECT RAISE(ABORT, 'vehicle node subtree exceeds depth 8')
  WHERE (
    WITH RECURSIVE
      up(id, depth) AS (
        SELECT NEW.parent_id, 1
        WHERE NEW.parent_id IS NOT NULL
        UNION ALL
        SELECT parent.parent_id, up.depth + 1
        FROM vehicle_nodes AS parent
        JOIN up ON parent.id = up.id
        WHERE parent.parent_id IS NOT NULL AND up.depth < 8
      ),
      down(id, depth) AS (
        SELECT NEW.id, 1
        UNION ALL
        SELECT child.id, down.depth + 1
        FROM vehicle_nodes AS child
        JOIN down ON child.parent_id = down.id
        WHERE down.depth < 8
      )
    SELECT COALESCE((SELECT MAX(depth) FROM up), 0) + (SELECT MAX(depth) FROM down)
  ) > 8;
END;

CREATE TRIGGER vehicle_nodes_parent_guard_update
BEFORE UPDATE OF parent_id ON vehicle_nodes
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'vehicle node parent does not exist')
  WHERE NEW.parent_id IS NOT NULL
    AND (SELECT id FROM vehicle_nodes WHERE id = NEW.parent_id) IS NULL;

  SELECT RAISE(ABORT, 'vehicle node parent is a different vehicle')
  WHERE NEW.parent_id IS NOT NULL
    AND (SELECT vehicle_id FROM vehicle_nodes WHERE id = NEW.parent_id) IS NOT NEW.vehicle_id;

  SELECT RAISE(ABORT, 'vehicle node parent is retired')
  WHERE NEW.parent_id IS NOT NULL
    AND (SELECT retired_at FROM vehicle_nodes WHERE id = NEW.parent_id) IS NOT NULL;

  SELECT RAISE(ABORT, 'vehicle node parent would cycle')
  WHERE NEW.parent_id IS NOT NULL
    AND EXISTS (
      WITH RECURSIVE down(id) AS (
        SELECT NEW.id
        UNION ALL
        SELECT child.id
        FROM vehicle_nodes AS child
        JOIN down ON child.parent_id = down.id
      )
      SELECT 1 FROM down WHERE id = NEW.parent_id
    );

  SELECT RAISE(ABORT, 'vehicle node subtree exceeds depth 8')
  WHERE (
    WITH RECURSIVE
      up(id, depth) AS (
        SELECT NEW.parent_id, 1
        WHERE NEW.parent_id IS NOT NULL
        UNION ALL
        SELECT parent.parent_id, up.depth + 1
        FROM vehicle_nodes AS parent
        JOIN up ON parent.id = up.id
        WHERE parent.parent_id IS NOT NULL AND up.depth < 8
      ),
      down(id, depth) AS (
        SELECT NEW.id, 1
        UNION ALL
        SELECT child.id, down.depth + 1
        FROM vehicle_nodes AS child
        JOIN down ON child.parent_id = down.id
        WHERE down.depth < 8
      )
    SELECT COALESCE((SELECT MAX(depth) FROM up), 0) + (SELECT MAX(depth) FROM down)
  ) > 8;
END;

CREATE TRIGGER vehicle_node_events_no_delete
BEFORE DELETE ON vehicle_node_events
BEGIN
  SELECT RAISE(ABORT, 'vehicle node events cannot be deleted');
END;

CREATE TRIGGER vehicle_node_events_no_update
BEFORE UPDATE ON vehicle_node_events
BEGIN
  SELECT RAISE(ABORT, 'vehicle node events are append-only');
END;

CREATE TRIGGER vehicle_node_events_event_seq_monotonic
BEFORE INSERT ON vehicle_node_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'vehicle_node_events.event_seq must be the next integer')
  WHERE NEW.event_seq IS NOT (
    SELECT COALESCE(MAX(event_seq), 0) + 1 FROM vehicle_node_events
  );
END;
