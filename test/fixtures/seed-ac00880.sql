-- Lug-torque row written by seedProvenance at ac00880 for value_key lug_nut_torque.
-- Column values are copied from that commit's LUG_NUT_TORQUE_* constants.
-- The seed picked the row id and timestamp at runtime; they are pinned here so the
-- fixture is text and does not need git history. created_by_user_id is the active
-- administrator, the same user the seed used.
INSERT INTO spec_values (
  id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
  decision_label, supersedes_id, created_by_user_id, created_at
)
SELECT
  'ac00880-lug-nut-torque-v1',
  'lug_nut_torque',
  'v1',
  '80',
  'ft-lb',
  'owner manual',
  '2004 Nissan 350Z owner''s manual p. 6-6 (third-party copy on carmanualsonline.info, not Nissan-hosted), 80 ft-lb (108 N·m); value approved by Colton Wiles on 2026-10-25',
  'Colton Wiles',
  '2026-10-25',
  'Colton decision 2026-10-25',
  NULL,
  id,
  '2026-10-25T00:00:00.000Z'
FROM users
WHERE role = 'administrator' AND active = 1
ORDER BY created_at
LIMIT 1;
