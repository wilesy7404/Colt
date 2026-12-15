CREATE TRIGGER measurement_limits_no_delete
BEFORE DELETE ON measurement_limits
BEGIN
  SELECT RAISE(ABORT, 'measurement limits cannot be deleted');
END;

CREATE TRIGGER measurement_limits_no_update
BEFORE UPDATE ON measurement_limits
BEGIN
  SELECT RAISE(ABORT, 'measurement limits are append-only');
END;

CREATE TRIGGER measurement_thresholds_no_delete
BEFORE DELETE ON measurement_thresholds
BEGIN
  SELECT RAISE(ABORT, 'measurement thresholds cannot be deleted');
END;

CREATE TRIGGER measurement_thresholds_no_update
BEFORE UPDATE ON measurement_thresholds
BEGIN
  SELECT RAISE(ABORT, 'measurement thresholds are append-only');
END;

CREATE TRIGGER measurement_readings_no_delete
BEFORE DELETE ON measurement_readings
BEGIN
  SELECT RAISE(ABORT, 'measurement readings cannot be deleted');
END;

CREATE TRIGGER measurement_readings_no_update
BEFORE UPDATE ON measurement_readings
BEGIN
  SELECT RAISE(ABORT, 'measurement readings are append-only');
END;

CREATE TRIGGER measurement_readings_odometer_high_water
BEFORE INSERT ON measurement_readings
FOR EACH ROW
BEGIN
  -- A new reading uses the vehicle high-water mark. A correction is checked against its neighbors by seq.
  SELECT RAISE(ABORT, 'odometer is below the latest reading on this vehicle')
  WHERE NEW.supersedes_reading_id IS NULL
    AND EXISTS (
      SELECT 1
      FROM measurement_readings AS prior
      JOIN vehicle_nodes AS prior_node ON prior_node.id = prior.vehicle_node_id
      JOIN vehicle_nodes AS new_node ON new_node.id = NEW.vehicle_node_id
      WHERE prior_node.vehicle_id = new_node.vehicle_id
        AND NOT EXISTS (
          SELECT 1 FROM measurement_readings AS newer
          WHERE newer.supersedes_reading_id = prior.id
        )
        AND prior.odometer_miles > NEW.odometer_miles
    );

  SELECT RAISE(ABORT, 'correction odometer is outside the neighboring readings')
  WHERE NEW.supersedes_reading_id IS NOT NULL
    AND (
      NEW.odometer_miles < COALESCE((
        SELECT prior.odometer_miles
        FROM measurement_readings AS prior
        WHERE prior.vehicle_node_id = NEW.vehicle_node_id
          AND prior.kind = NEW.kind
          AND prior.seq < (SELECT seq FROM measurement_readings WHERE id = NEW.supersedes_reading_id)
          AND NOT EXISTS (
            SELECT 1 FROM measurement_readings AS newer
            WHERE newer.supersedes_reading_id = prior.id
          )
        ORDER BY prior.seq DESC
        LIMIT 1
      ), NEW.odometer_miles)
      OR NEW.odometer_miles > COALESCE((
        SELECT nxt.odometer_miles
        FROM measurement_readings AS nxt
        WHERE nxt.vehicle_node_id = NEW.vehicle_node_id
          AND nxt.kind = NEW.kind
          AND nxt.id != NEW.supersedes_reading_id
          AND nxt.seq > (SELECT seq FROM measurement_readings WHERE id = NEW.supersedes_reading_id)
          AND NOT EXISTS (
            SELECT 1 FROM measurement_readings AS newer
            WHERE newer.supersedes_reading_id = nxt.id
          )
        ORDER BY nxt.seq ASC
        LIMIT 1
      ), NEW.odometer_miles)
    );
END;
