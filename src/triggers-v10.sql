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
  SELECT RAISE(ABORT, 'odometer is below the latest reading on this vehicle')
  WHERE EXISTS (
    SELECT 1
    FROM measurement_readings AS prior
    JOIN vehicle_nodes AS prior_node ON prior_node.id = prior.vehicle_node_id
    JOIN vehicle_nodes AS new_node ON new_node.id = NEW.vehicle_node_id
    WHERE prior_node.vehicle_id = new_node.vehicle_id
      AND prior.id IS NOT NEW.supersedes_reading_id
      AND NOT EXISTS (
        SELECT 1 FROM measurement_readings AS newer
        WHERE newer.supersedes_reading_id = prior.id
      )
      AND prior.odometer_miles > NEW.odometer_miles
  );
END;
