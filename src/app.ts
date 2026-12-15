import type { Store } from './db.ts';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit } from './audit.ts';
import { assessVehicle } from './assessment.ts';
import { componentStatus } from './component-status.ts';
import {
  changeNodeKind,
  changeNodeWearType,
  createVehicleNode,
  getComponentNode,
  listComponentTree,
  readDepth,
} from './component-tree.ts';
import {
  carryMeasurementLimits,
  correctReading,
  listMeasurements,
  parseCarryBody,
  parseCheckBody,
  parseCorrectionBody,
  parseLimitBody,
  parsePitBody,
  parseThresholdBody,
  parseUnitBody,
  recordReadings,
  reviseMeasurementLimits,
  reviseMeasurementThresholds,
  setMeasurementUnit,
} from './measurements.ts';
import { changePassword, createUser, listUsers, login, logout, requireUser, userFromToken, type User } from './auth.ts';
import { exportSnapshot, restoreSnapshot, type Snapshot } from './backup.ts';
import { createCategory, listCategories } from './categories.ts';
import {
  abandonChecklistRun,
  addChecklistItem,
  completeChecklistRun,
  createChecklistTemplate,
  listChecklistRuns,
  listChecklistTemplates,
  recordChecklistResult,
  startChecklistRun,
} from './checklists.ts';
import { createLooseComponent, linkPartCategory, listTopUps } from './component-work.ts';
import { currentSpec, listCurrentSpecs, reviseSpec } from './provenance.ts';
import { SCHEMA_VERSION } from './db.ts';
import { AppError, isAppError } from './errors.ts';
import {
  approveCatalogItem,
  createKit,
  createPart,
  setPartCatalogNumber,
  listComponents,
  listKits,
  listParts,
  listStockMovements,
  openKit,
  recordStockMovement,
} from './inventory.ts';
import {
  abortTransaction,
  commitTransaction,
  createDraftTransaction,
  createEvent,
  correctVehicleYear,
  createRule,
  createVehicle,
  getRule,
  getTransaction,
  listAudit,
  listBaselines,
  listDefects,
  listEvents,
  listInspections,
  listInstallations,
  listRemovals,
  listRules,
  listSessions,
  listVehicles,
  mapRule,
  recordInspection,
  resolveUnscopedFail,
  recordSession,
  reportDefect,
  resolveDefect,
  updateRule,
  type MeasurementSpec,
} from './maintenance.ts';
import { correctUsageSession } from './usage.ts';
import { many, one } from './db.ts';
import {
  asObject,
  nonNegative,
  optString,
  readBoolean,
  readOptionalNumber,
  reqNumber,
  reqString,
} from './validate.ts';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const publicDir = path.join(rootDir, 'public');

type Handler = (ctx: {
  db: Store;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: Record<string, string>;
  user: User | null;
  body: unknown;
}) => Promise<void> | void;

type Route = {
  method: string;
  pathname: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  admin?: { action: string; entityType?: string; entity: string; message?: string; rejectBeforeBody?: boolean };
  signInBeforeBody?: boolean;
};

export function createApp(db: Store): http.Server {
  // Every API route is registered in buildRoutes(). There are no special-case registrations.
  const routes = buildRoutes();
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (!url.pathname.startsWith('/api/')) {
        serveStatic(url.pathname, res);
        return;
      }
      const match = matchRoute(routes, req.method ?? 'GET', url.pathname);
      if (!match) throw new AppError(404, 'That API route does not exist.', 'not_found');
      const user = userFromToken(db, bearer(req));
      const limit = url.pathname === '/api/admin/restore' ? 20_000_000 : 1_000_000;
      if (match.route.admin?.rejectBeforeBody) {
        if (!user || !user.active) {
          await discardBody(req, limit);
          throw new AppError(401, 'Sign in is required.', 'unauthorized');
        }
        if (user.role !== 'administrator') {
          try {
            await discardBody(req, limit);
          } catch (error) {
            if (isAppError(error) && error.status === 413) auditCrewForbidden(db, user, match.route, match.params);
            throw error;
          }
          auditCrewForbidden(db, user, match.route, match.params);
        }
      }
      if (match.route.signInBeforeBody && (!user || !user.active)) {
        throw new AppError(401, 'Sign in is required.', 'unauthorized');
      }
      if (match.route.admin && user && user.role !== 'administrator') {
        let text: string | null;
        try {
          text = await collectBody(req, limit);
        } catch (error) {
          if (isAppError(error) && error.status === 413) auditCrewForbidden(db, user, match.route, match.params);
          throw error;
        }
        let body: unknown = {};
        if (text !== null) {
          try {
            body = JSON.parse(text);
          } catch {
            auditCrewForbidden(db, user, match.route, match.params);
          }
        }
        await match.route.handler({ db, req, res, url, params: match.params, user, body });
        return;
      }
      const body = await readBody(req, limit);
      await match.route.handler({ db, req, res, url, params: match.params, user, body });
    } catch (error) {
      if (isAppError(error)) {
        send(res, error.status, { error: error.code, message: error.message });
        return;
      }
      console.error(error);
      send(res, 500, { error: 'server_error', message: 'The server could not complete that request.' });
    }
  });
}

export function buildRoutes(): Route[] {
  return [
    route('GET', '/api/health', ({ res }) => {
      send(res, 200, {
        ok: true,
        phase: 1,
        schemaVersion: SCHEMA_VERSION,
        database: 'sqlite',
        offlineSync: false,
        crossDeviceSync: false,
        nativeIphoneApp: false,
        serviceIntervalsVerified: false,
        maintenanceHistorySeeded: false,
        categoryCatalogSeeded: true,
        numericIntervalsSeeded: false,
      });
    }),
    route('POST', '/api/session', ({ db, res, body }) => {
      const obj = asObject(body);
      const result = login(db, reqString(obj, 'username'), String(obj.password ?? ''));
      send(res, 200, result);
    }),
    route('DELETE', '/api/session', ({ db, req, res }) => {
      const token = bearer(req);
      if (token) logout(db, token);
      send(res, 200, { ok: true });
    }),
    route('POST', '/api/me/password', ({ db, req, res, user, body }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      changePassword(db, actor, reqString(obj, 'currentPassword'), reqString(obj, 'newPassword'), {
        keepToken: bearer(req),
      });
      send(res, 200, { ok: true });
    }),
    route('GET', '/api/me', ({ res, user }) => {
      send(res, 200, { user: requireUser(user) });
    }),
    route('GET', '/api/vehicles', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { vehicles: listVehicles(db) });
    }),
    route('POST', '/api/vehicles', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        audit(db, {
          actorUserId: actor.id,
          action: 'vehicle_create_rejected',
          entityType: 'vehicle',
          entityId: 'vehicles',
          after: { status: 403 },
        });
        throw new AppError(403, 'Only an administrator can add vehicles.', 'forbidden');
      }
      const obj = asObject(body);
      const year = readOptionalNumber(obj, 'year');
      send(res, 201, {
        vehicle: createVehicle(db, actor, {
          name: reqString(obj, 'name'),
          year: year === undefined ? null : year,
          make: optString(obj, 'make'),
          model: optString(obj, 'model'),
          notes: optString(obj, 'notes'),
        }),
      });
    }, { action: 'vehicle_create_rejected', entityType: 'vehicle', entity: 'vehicles', message: 'Only an administrator can add vehicles.' }),
    route('PATCH', '/api/vehicles/:id', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'vehicle_year_correction_rejected',
        'vehicle',
        params.id,
        'Only an administrator can correct a vehicle year.',
      );
      const obj = asObject(body);
      for (const key of Object.keys(obj)) {
        if (key !== 'year') throw new AppError(400, 'Only year can be corrected.', 'validation');
      }
      send(res, 200, { vehicle: correctVehicleYear(db, actor, params.id, obj.year) });
    }, {
      action: 'vehicle_year_correction_rejected',
      entityType: 'vehicle',
      entity: 'id',
      message: 'Only an administrator can correct a vehicle year.',
    }),
    route('GET', '/api/vehicles/:id/assessment', ({ db, res, user, params }) => {
      requireUser(user);
      send(res, 200, assessVehicle(db, params.id));
    }),
    route('GET', '/api/cars/:id/component-status', ({ db, res, user, params }) => {
      requireUser(user);
      send(res, 200, componentStatus(db, params.id));
    }),
    route('GET', '/api/cars/:id/components', ({ db, res, user, url, params }) => {
      requireUser(user);
      const depth = readDepth(url.searchParams.get('depth'));
      const includeRetired = url.searchParams.get('includeRetired') === '1';
      send(res, 200, listComponentTree(db, params.id, depth, includeRetired));
    }),
    route('GET', '/api/cars/:id/components/:nodeId', ({ db, res, user, url, params }) => {
      requireUser(user);
      const includeRetired = url.searchParams.get('includeRetired') === '1';
      send(res, 200, getComponentNode(db, params.id, params.nodeId, includeRetired));
    }),
    route('POST', '/api/cars/:id/components', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'node_create_rejected',
        'vehicle_node',
        'components',
        'Only an administrator can add a component-tree node.',
      );
      const obj = asObject(body);
      const allowed = new Set(['stableKey', 'kind', 'displayName', 'position', 'parentId', 'categoryId']);
      for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) throw new AppError(400, `${key} is not a create field.`, 'validation');
      }
      const position = obj.position === undefined || obj.position === null ? null : reqString(obj, 'position');
      const parentId = obj.parentId === undefined || obj.parentId === null ? null : reqString(obj, 'parentId');
      const categoryId = obj.categoryId === undefined || obj.categoryId === null ? null : reqString(obj, 'categoryId');
      const result = createVehicleNode(db, actor, params.id, {
        stableKey: reqString(obj, 'stableKey'),
        kind: reqString(obj, 'kind'),
        displayName: reqString(obj, 'displayName'),
        position,
        parentId,
        categoryId,
      });
      send(res, result.created ? 201 : 200, { node: result.node });
    }, {
      action: 'node_create_rejected',
      entityType: 'vehicle_node',
      entity: 'components',
      message: 'Only an administrator can add a component-tree node.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/components/:nodeId/kind', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'vehicle_node_kind_rejected',
        'vehicle_node',
        params.nodeId,
        'Only an administrator can change a component kind.',
      );
      const obj = asObject(body);
      for (const key of Object.keys(obj)) {
        if (key !== 'kind') throw new AppError(400, 'Only kind can be changed on this route.', 'validation');
      }
      send(res, 200, { node: changeNodeKind(db, actor, params.id, params.nodeId, obj.kind) });
    }, {
      action: 'vehicle_node_kind_rejected',
      entityType: 'vehicle_node',
      entity: 'nodeId',
      message: 'Only an administrator can change a component kind.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/components/:nodeId/wear-type', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'node_wear_type_rejected',
        'vehicle_node',
        params.nodeId,
        'Only an administrator can set a wear type.',
      );
      const obj = asObject(body);
      for (const key of Object.keys(obj)) {
        if (key !== 'wearType') throw new AppError(400, 'Only wearType can be changed on this route.', 'validation');
      }
      send(res, 200, { node: changeNodeWearType(db, actor, params.id, params.nodeId, obj.wearType) });
    }, {
      action: 'node_wear_type_rejected',
      entityType: 'vehicle_node',
      entity: 'nodeId',
      message: 'Only an administrator can set a wear type.',
      rejectBeforeBody: true,
    }),
    route('GET', '/api/cars/:id/components/:nodeId/measurements', ({ db, res, user, params }) => {
      requireUser(user);
      send(res, 200, listMeasurements(db, params.id, params.nodeId));
    }),
    route('POST', '/api/cars/:id/components/:nodeId/measurement-unit', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'measurement_unit_rejected',
        'vehicle_node',
        params.nodeId,
        'Only an administrator can set a measurement unit.',
      );
      const result = setMeasurementUnit(db, actor, params.id, params.nodeId, parseUnitBody(body));
      send(res, result.created ? 201 : 200, { limit: result.limit });
    }, {
      action: 'measurement_unit_rejected',
      entityType: 'vehicle_node',
      entity: 'nodeId',
      message: 'Only an administrator can set a measurement unit.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/components/:nodeId/measurement-limits/carry-over', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'measurement_limit_carry_rejected',
        'vehicle_node',
        params.nodeId,
        'Only an administrator can carry measurement limits forward.',
      );
      parseCarryBody(body);
      send(res, 201, { carry: carryMeasurementLimits(db, actor, params.id, params.nodeId) });
    }, {
      action: 'measurement_limit_carry_rejected',
      entityType: 'vehicle_node',
      entity: 'nodeId',
      message: 'Only an administrator can carry measurement limits forward.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/components/:nodeId/measurement-limits', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'measurement_limit_rejected',
        'vehicle_node',
        params.nodeId,
        'Only an administrator can set measurement limits.',
      );
      send(res, 201, { limit: reviseMeasurementLimits(db, actor, params.id, params.nodeId, parseLimitBody(body)) });
    }, {
      action: 'measurement_limit_rejected',
      entityType: 'vehicle_node',
      entity: 'nodeId',
      message: 'Only an administrator can set measurement limits.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/components/:nodeId/measurement-thresholds', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'measurement_threshold_rejected',
        'vehicle_node',
        params.nodeId,
        'Only an administrator can set measurement thresholds.',
      );
      send(res, 201, { threshold: reviseMeasurementThresholds(db, actor, params.id, params.nodeId, parseThresholdBody(body)) });
    }, {
      action: 'measurement_threshold_rejected',
      entityType: 'vehicle_node',
      entity: 'nodeId',
      message: 'Only an administrator can set measurement thresholds.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/components/:nodeId/measurements/:readingId/corrections', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(
        db,
        user,
        'measurement_correct_rejected',
        'measurement_reading',
        params.readingId,
        'Only an administrator can correct a measurement.',
      );
      send(res, 201, {
        reading: correctReading(db, actor, params.id, params.nodeId, params.readingId, parseCorrectionBody(body)),
      });
    }, {
      action: 'measurement_correct_rejected',
      entityType: 'measurement_reading',
      entity: 'readingId',
      message: 'Only an administrator can correct a measurement.',
      rejectBeforeBody: true,
    }),
    route('POST', '/api/cars/:id/measurements/pit', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      const result = recordReadings(db, actor, params.id, parsePitBody(body));
      send(res, result.created ? 201 : 200, { readings: result.readings });
    }, undefined, { signInBeforeBody: true }),
    route('POST', '/api/cars/:id/measurements/check', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      const result = recordReadings(db, actor, params.id, parseCheckBody(body));
      send(res, result.created ? 201 : 200, { readings: result.readings });
    }, undefined, { signInBeforeBody: true }),
    route('GET', '/api/users', ({ db, res, user }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') throw new AppError(403, 'Only an administrator can list users.', 'forbidden');
      send(res, 200, { users: listUsers(db) });
    }),
    route('POST', '/api/users', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        audit(db, {
          actorUserId: actor.id,
          action: 'user_create_rejected',
          entityType: 'user',
          entityId: 'users',
          after: { status: 403 },
        });
        throw new AppError(403, 'Only an administrator can manage users.', 'forbidden');
      }
      const obj = asObject(body);
      const role = reqString(obj, 'role');
      if (role !== 'administrator' && role !== 'race_day') {
        throw new AppError(400, 'role must be administrator or race_day.', 'validation');
      }
      send(res, 201, {
        user: createUser(db, actor, {
          username: reqString(obj, 'username'),
          displayName: reqString(obj, 'displayName'),
          role,
          password: reqString(obj, 'password'),
        }),
      });
    }, { action: 'user_create_rejected', entityType: 'user', entity: 'users', message: 'Only an administrator can manage users.' }),
    route('GET', '/api/component-categories', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { categories: listCategories(db) });
    }),
    route('POST', '/api/component-categories', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        audit(db, {
          actorUserId: actor.id,
          action: 'category_create_rejected',
          entityType: 'component_category',
          entityId: 'categories',
          after: { status: 403 },
        });
        throw new AppError(403, 'Only an administrator can add component categories.', 'forbidden');
      }
      const obj = asObject(body);
      if (obj.lapInterval !== undefined || obj.engineHourInterval !== undefined || obj.calendarIntervalDays !== undefined || obj.torque !== undefined) {
        throw new AppError(400, 'Categories do not store intervals or torque.', 'validation');
      }
      send(res, 201, {
        category: createCategory(db, actor, {
          name: reqString(obj, 'name'),
          groupKey: reqString(obj, 'groupKey'),
          specCategory: reqString(obj, 'specCategory'),
          description: optString(obj, 'description'),
        }),
      });
    }, { action: 'category_create_rejected', entityType: 'component_category', entity: 'categories', message: 'Only an administrator can add component categories.' }),
    route('GET', '/api/parts', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { parts: listParts(db) });
    }),
    route('POST', '/api/parts/:id/tracking', ({ db, res, user, body, params }) => {
      const actor = requireInventoryAdmin(db, user, 'part_tracking_rejected', params.id);
      const obj = asObject(body);
      const trackingClass = optString(obj, 'trackingClass');
      send(res, 200, {
        part: linkPartCategory(db, actor, params.id, {
          categoryId: reqString(obj, 'categoryId'),
          trackingClass: trackingClass || undefined,
        }),
      });
    }, { action: 'part_tracking_rejected', entityType: 'part', entity: 'id' }),
    route('POST', '/api/parts', ({ db, res, user, body }) => {
      const actor = requireInventoryAdmin(db, user, 'part_create_rejected', 'catalog');
      const obj = asObject(body);
      const kitKind = reqString(obj, 'kitKind');
      if (kitKind !== 'none' && kitKind !== 'sealed_stud_set') {
        throw new AppError(400, 'kitKind must be none or sealed_stud_set.', 'validation');
      }
      send(res, 201, {
        part: createPart(db, actor, {
          catalogNumber: kitKind === 'sealed_stud_set' ? blankToNull(obj.catalogNumber) : reqString(obj, 'catalogNumber'),
          description: reqString(obj, 'description'),
          unitOfMeasure: reqString(obj, 'unitOfMeasure'),
          category: optString(obj, 'category'),
          reorderThreshold: nullableNumber(obj, 'reorderThreshold'),
          minimumQuantity: nullableNumber(obj, 'minimumQuantity'),
          desiredQuantity: nullableNumber(obj, 'desiredQuantity'),
          supplierName: optString(obj, 'supplierName'),
          purchasingNotes: optString(obj, 'purchasingNotes'),
          kitKind,
        }),
      });
    }, { action: 'part_create_rejected', entityType: 'part', entity: 'catalog' }),
    route('POST', '/api/parts/:id/approve', ({ db, res, user, params, body }) => {
      const actor = requireInventoryAdmin(db, user, 'catalog_approve_rejected', params.id);
      const obj = asObject(body);
      send(res, 200, { part: approveCatalogItem(db, actor, params.id, reqString(obj, 'approvalSource')) });
    }, { action: 'catalog_approve_rejected', entityType: 'part', entity: 'id' }),
    route('GET', '/api/kits', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { kits: listKits(db) });
    }),
    route('POST', '/api/kits', ({ db, res, user, body }) => {
      const actor = requireInventoryAdmin(db, user, 'kit_receive_rejected', 'catalog', 'kit');
      const obj = asObject(body);
      send(res, 201, {
        kit: createKit(db, actor, {
          partId: reqString(obj, 'partId'),
          humanLabel: reqString(obj, 'humanLabel'),
          location: optString(obj, 'location'),
          notes: optString(obj, 'notes'),
        }),
      });
    }, { action: 'kit_receive_rejected', entityType: 'kit', entity: 'catalog' }),
    route('POST', '/api/kits/:id/open', ({ db, res, user, params }) => {
      const actor = requireUser(user);
      send(res, 200, { kit: openKit(db, actor, params.id) });
    }),
    route('GET', '/api/stock-movements', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { stockMovements: camelize(listStockMovements(db)) });
    }),
    route('POST', '/api/stock-movements', ({ db, res, user, body }) => {
      const actor = requireInventoryAdmin(db, user, 'stock_movement_rejected', 'stock');
      const obj = asObject(body);
      const movementType = reqString(obj, 'movementType');
      if (movementType === 'consume') {
        throw new AppError(422, 'Stock is consumed only when a maintenance transaction commits.', 'incomplete_transaction');
      }
      if (movementType !== 'receive' && movementType !== 'adjust') {
        throw new AppError(400, 'movementType must be receive or adjust.', 'validation');
      }
      if (readBoolean(obj, 'authorizedNegativeException')) {
        throw new AppError(400, 'Negative stock is not allowed.', 'negative_stock');
      }
      send(res, 201, {
        stockMovement: camelize(
          recordStockMovement(db, actor, {
            partId: reqString(obj, 'partId'),
            movementType,
            quantityDelta: reqNumber(obj, 'quantityDelta'),
            notes: optString(obj, 'notes'),
            reason: optString(obj, 'reason'),
          }),
        ),
      });
    }, { action: 'stock_movement_rejected', entityType: 'part', entity: 'stock' }),
    route('PATCH', '/api/parts/:id', ({ db, res, user, body, params }) => {
      const actor = requireInventoryAdmin(db, user, 'part_update_rejected', params.id);
      const obj = asObject(body);
      send(res, 200, { part: setPartCatalogNumber(db, actor, params.id, reqString(obj, 'catalogNumber')) });
    }, { action: 'part_update_rejected', entityType: 'part', entity: 'id' }),
    route('GET', '/api/components', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { components: camelize(listComponents(db)) });
    }),
    route('POST', '/api/components', ({ db, res, user, body }) => {
      const actor = requireInventoryAdmin(db, user, 'component_create_rejected', 'catalog', 'part');
      const obj = asObject(body);
      send(res, 201, {
        component: camelize(
          createLooseComponent(db, actor, {
            partId: reqString(obj, 'partId'),
            physicalMark: optString(obj, 'physicalMark'),
            notes: optString(obj, 'notes'),
          }),
        ),
      });
    }, { action: 'component_create_rejected', entityType: 'part', entity: 'catalog' }),
    route('GET', '/api/installations', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { installations: camelize(listInstallations(db)) });
    }),
    route('GET', '/api/removals', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { removals: camelize(listRemovals(db)) });
    }),
    route('GET', '/api/maintenance-rules', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { rules: listRules(db) });
    }),
    route('POST', '/api/maintenance-rules', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        const kind = body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>).ruleKind
          : undefined;
        audit(db, {
          actorUserId: actor.id,
          action: 'rule_create_rejected',
          entityType: 'maintenance_rule',
          entityId: 'rules',
          after: {
            status: 403,
            ...(kind === 'vehicle' || kind === 'sealed_stud_set' ? { ruleKind: kind } : {}),
          },
        });
        throw new AppError(403, 'Race-day users cannot create or change maintenance rules.', 'forbidden');
      }
      send(res, 201, { rule: createRule(db, actor, ruleWrite(asObject(body))) });
    }, { action: 'rule_create_rejected', entityType: 'maintenance_rule', entity: 'rules', message: 'Race-day users cannot create or change maintenance rules.' }),
    route('PATCH', '/api/maintenance-rules/:id', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        audit(db, {
          actorUserId: actor.id,
          action: 'rule_update_rejected',
          entityType: 'maintenance_rule',
          entityId: params.id,
          after: { status: 403 },
        });
        throw new AppError(403, 'Race-day users cannot create or change maintenance rules.', 'forbidden');
      }
      const existing = mapRule(getRule(db, params.id));
      send(res, 200, { rule: updateRule(db, actor, params.id, ruleWrite(asObject(body), existing)) });
    }, { action: 'rule_update_rejected', entityType: 'maintenance_rule', entity: 'id', message: 'Race-day users cannot create or change maintenance rules.' }),
    route('GET', '/api/spec-values', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { specValues: listCurrentSpecs(db) });
    }),
    route('GET', '/api/spec-values/:key', ({ db, res, user, params }) => {
      requireUser(user);
      send(res, 200, { specValue: currentSpec(db, params.key) });
    }),
    route('POST', '/api/spec-values/:key/revisions', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(db, user, 'spec_revision_rejected', 'spec_value', params.key, 'Race-day users cannot edit spec values.');
      const obj = asObject(body);
      send(res, 201, {
        specValue: reviseSpec(db, actor, params.key, {
          revision: reqString(obj, 'revision'),
          valueText: reqString(obj, 'valueText'),
          unit: reqString(obj, 'unit'),
          sourceType: reqString(obj, 'sourceType'),
          source: reqString(obj, 'source'),
          approvedBy: reqString(obj, 'approvedBy'),
          approvedOn: reqString(obj, 'approvedOn'),
          decisionLabel: optionalDecisionLabel(obj),
        }),
      });
    }, { action: 'spec_revision_rejected', entityType: 'spec_value', entity: 'id', message: 'Race-day users cannot edit spec values.' }),
    route('GET', '/api/inspections', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { inspections: camelize(listInspections(db)) });
    }),
    route('POST', '/api/inspections', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      const measurements = obj.measurements;
      send(res, 201, {
        inspection: camelize(
          recordInspection(db, actor, {
            vehicleId: reqString(obj, 'vehicleId'),
            eventId: optionalId(obj, 'eventId'),
            sessionId: optionalId(obj, 'sessionId'),
            ruleId: optionalId(obj, 'ruleId'),
            componentId: optionalId(obj, 'componentId'),
            kitId: optionalId(obj, 'kitId'),
            inspectionKind: reqString(obj, 'inspectionKind'),
            result: reqString(obj, 'result'),
            measurements: measurements && typeof measurements === 'object' && !Array.isArray(measurements) ? measurements as Record<string, unknown> : {},
            notes: optString(obj, 'notes'),
            performedAt: reqString(obj, 'performedAt'),
            maintenanceTransactionId: null,
          }),
        ),
      });
    }),
    route('POST', '/api/inspections/:id/resolve', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(db, user, 'inspection_resolve_rejected', 'inspection', params.id, 'Only an administrator can resolve a car-level failure.');
      const obj = asObject(body);
      const passInspectionIds = Array.isArray(obj.passInspectionIds) ? obj.passInspectionIds.map(String) : [];
      const replacedKitIds = Array.isArray(obj.replacedKitIds) ? obj.replacedKitIds.map(String) : [];
      send(res, 200, {
        resolution: resolveUnscopedFail(db, actor, params.id, { passInspectionIds, replacedKitIds }),
      });
    }, { action: 'inspection_resolve_rejected', entityType: 'inspection', entity: 'id', message: 'Only an administrator can resolve a car-level failure.' }),
    route('GET', '/api/sessions', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { sessions: camelize(listSessions(db)) });
    }),
    route('POST', '/api/sessions', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      send(res, 201, {
        session: camelize(
          recordSession(db, actor, {
            vehicleId: reqString(obj, 'vehicleId'),
            eventId: optionalId(obj, 'eventId'),
            name: reqString(obj, 'name'),
            lapsCompleted: reqNumber(obj, 'lapsCompleted'),
            engineHoursAdded: reqNumber(obj, 'engineHoursAdded'),
            meterNote: optString(obj, 'meterNote'),
            notes: optString(obj, 'notes'),
            clientRequestId: reqString(obj, 'clientRequestId'),
          }),
        ),
      });
    }),
    route('POST', '/api/sessions/:id/corrections', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(db, user, 'session_correction_rejected', 'session', params.id, 'Only an administrator can correct a usage entry. Record a new session instead of changing this one.');
      const obj = asObject(body);
      send(res, 201, {
        session: camelize(
          correctUsageSession(db, actor, params.id, {
            clientRequestId: reqString(obj, 'clientRequestId'),
            lapsCompleted: reqNumber(obj, 'lapsCompleted'),
            engineHoursAdded: reqNumber(obj, 'engineHoursAdded'),
            notes: optString(obj, 'notes'),
          }),
        ),
      });
    }, { action: 'session_correction_rejected', entityType: 'session', entity: 'id', message: 'Only an administrator can correct a usage entry. Record a new session instead of changing this one.' }),
    route('GET', '/api/events', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { events: camelize(listEvents(db)) });
    }),
    route('POST', '/api/events', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        audit(db, {
          actorUserId: actor.id,
          action: 'event_create_rejected',
          entityType: 'event',
          entityId: 'events',
          after: { status: 403 },
        });
        throw new AppError(403, 'Only an administrator can configure events.', 'forbidden');
      }
      const obj = asObject(body);
      send(res, 201, {
        event: camelize(
          createEvent(db, actor, {
            vehicleId: reqString(obj, 'vehicleId'),
            name: reqString(obj, 'name'),
            series: optString(obj, 'series'),
            location: optString(obj, 'location'),
            startsOn: optionalId(obj, 'startsOn'),
            endsOn: optionalId(obj, 'endsOn'),
            expectedLaps: nullableNumber(obj, 'expectedLaps'),
            expectedEngineHours: nullableNumber(obj, 'expectedEngineHours'),
            notes: optString(obj, 'notes'),
          }),
        ),
      });
    }, { action: 'event_create_rejected', entityType: 'event', entity: 'events', message: 'Only an administrator can configure events.' }),
    route('GET', '/api/defects', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { defects: camelize(listDefects(db)) });
    }),
    route('POST', '/api/defects', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      send(res, 201, {
        defect: camelize(
          reportDefect(db, actor, {
            vehicleId: reqString(obj, 'vehicleId'),
            componentId: optionalId(obj, 'componentId'),
            categoryId: optionalId(obj, 'categoryId'),
            locationNote: reqString(obj, 'locationNote'),
            severity: reqString(obj, 'severity'),
            notes: reqString(obj, 'notes'),
          }),
        ),
      });
    }),
    route('POST', '/api/defects/:id/resolve', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(db, user, 'defect_resolve_rejected', 'defect', params.id, 'Only an administrator can close a critical defect.');
      const obj = asObject(body);
      send(res, 200, { defect: camelize(resolveDefect(db, actor, params.id, reqString(obj, 'resolutionNotes'))) });
    }, { action: 'defect_resolve_rejected', entityType: 'defect', entity: 'id', message: 'Only an administrator can close a critical defect.' }),
    route('GET', '/api/checklist-templates', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { templates: camelize(listChecklistTemplates(db)) });
    }),
    route('POST', '/api/checklist-templates', ({ db, res, user, body }) => {
      const actor = rejectUnlessAdmin(db, user, 'checklist_template_rejected', 'checklist_template', 'templates', 'Only an administrator can define checklist templates.');
      const obj = asObject(body);
      send(res, 201, {
        template: camelize(createChecklistTemplate(db, actor, { name: reqString(obj, 'name'), notes: optString(obj, 'notes') })),
      });
    }, { action: 'checklist_template_rejected', entityType: 'checklist_template', entity: 'templates', message: 'Only an administrator can define checklist templates.' }),
    route('POST', '/api/checklist-templates/:id/items', ({ db, res, user, body, params }) => {
      const actor = rejectUnlessAdmin(db, user, 'checklist_item_rejected', 'checklist_template', params.id, 'Only an administrator can define checklist items.');
      const obj = asObject(body);
      send(res, 201, {
        item: camelize(
          addChecklistItem(db, actor, params.id, {
            prompt: reqString(obj, 'prompt'),
            safetyCritical: readBoolean(obj, 'safetyCritical'),
            categoryId: optionalId(obj, 'categoryId'),
            componentId: optionalId(obj, 'componentId'),
          }),
        ),
      });
    }, { action: 'checklist_item_rejected', entityType: 'checklist_template', entity: 'id', message: 'Only an administrator can define checklist items.' }),
    route('GET', '/api/checklist-runs', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { runs: camelize(listChecklistRuns(db)) });
    }),
    route('POST', '/api/events/:id/checklist-runs', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      send(res, 201, {
        run: camelize(
          startChecklistRun(db, actor, {
            eventId: params.id,
            templateId: reqString(obj, 'templateId'),
            clientRequestId: reqString(obj, 'clientRequestId'),
          }),
        ),
      });
    }),
    route('POST', '/api/checklist-runs/:id/complete', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      send(res, 200, { run: camelize(completeChecklistRun(db, actor, params.id, optString(asObject(body), 'idempotencyKey'))) });
    }),
    route('POST', '/api/checklist-runs/:id/abandon', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        const run = one<{ status: string }>(db, 'SELECT status FROM checklist_runs WHERE id = ?', [params.id]);
        audit(db, {
          actorUserId: actor.id,
          action: 'checklist_run_abandon_rejected',
          entityType: 'checklist_run',
          entityId: params.id,
          before: run ? { status: run.status } : undefined,
          after: { status: 403 },
        });
        throw new AppError(403, 'Only an administrator can abandon a checklist run.', 'forbidden');
      }
      send(res, 200, { run: camelize(abandonChecklistRun(db, actor, params.id, optString(asObject(body), 'idempotencyKey'))) });
    }, { action: 'checklist_run_abandon_rejected', entityType: 'checklist_run', entity: 'id', message: 'Only an administrator can abandon a checklist run.' }),
    route('GET', '/api/top-ups', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { topUps: camelize(listTopUps(db)) });
    }),
    route('POST', '/api/checklist-runs/:id/items/:itemId', ({ db, res, user, body, params }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      send(res, 200, {
        item: camelize(
          recordChecklistResult(db, actor, params.id, params.itemId, {
            result: reqString(obj, 'result'),
            notes: optString(obj, 'notes'),
          }),
        ),
      });
    }),
    route('GET', '/api/audit-records', ({ db, res, user }) => {
      const actor = requireUser(user);
      send(res, 200, { auditRecords: camelize(listAudit(db, actor)) });
    }),
    route('GET', '/api/service-baselines', ({ db, res, user }) => {
      requireUser(user);
      send(res, 200, { serviceBaselines: camelize(listBaselines(db)) });
    }),
    route('GET', '/api/maintenance-transactions', ({ db, res, user }) => {
      requireUser(user);
      const rows = many<{ id: string }>(db, 'SELECT id FROM maintenance_transactions ORDER BY created_at');
      send(res, 200, { transactions: rows.map((row) => getTransaction(db, row.id)) });
    }),
    route('POST', '/api/maintenance-transactions', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      const obj = asObject(body);
      send(res, 201, {
        transaction: createDraftTransaction(db, actor, {
          idempotencyKey: reqString(obj, 'idempotencyKey'),
          vehicleId: reqString(obj, 'vehicleId'),
          ruleId: reqString(obj, 'ruleId'),
          kind: reqString(obj, 'kind'),
          payload: obj.payload ?? {},
        }),
      });
    }),
    route('GET', '/api/maintenance-transactions/:id', ({ db, res, user, params }) => {
      requireUser(user);
      send(res, 200, { transaction: getTransaction(db, params.id) });
    }),
    route('POST', '/api/maintenance-transactions/:id/commit', ({ db, res, user, params }) => {
      const actor = requireUser(user);
      send(res, 200, commitTransaction(db, actor, params.id));
    }),
    route('POST', '/api/maintenance-transactions/:id/abort', ({ db, res, user, params }) => {
      const actor = requireUser(user);
      send(res, 200, { transaction: abortTransaction(db, actor, params.id) });
    }),
    route('GET', '/api/admin/export', ({ db, res, user }) => {
      rejectUnlessAdmin(db, user, 'backup_export_rejected', 'backup', 'export', 'Only an administrator can export a backup.');
      send(res, 200, exportSnapshot(db));
    }, { action: 'backup_export_rejected', entityType: 'backup', entity: 'export', message: 'Only an administrator can export a backup.' }),
    route('POST', '/api/admin/restore', ({ db, res, user, body }) => {
      const actor = requireUser(user);
      if (actor.role !== 'administrator') {
        audit(db, {
          actorUserId: actor.id,
          action: 'restore_rejected',
          entityType: 'backup',
          entityId: 'restore',
          after: { status: 403 },
        });
        throw new AppError(403, 'Only an administrator can restore a backup.', 'forbidden');
      }
      const result = restoreSnapshot(db, body as Snapshot, { actorUserId: actor.id, note: 'HTTP restore' });
      send(res, 200, { ok: true, ...result });
    }, { action: 'restore_rejected', entityType: 'backup', entity: 'restore', message: 'Only an administrator can restore a backup.' }),
  ];
}

function ruleWrite(obj: Record<string, unknown>, existing?: ReturnType<typeof mapRule>) {
  const action = existing && !Object.prototype.hasOwnProperty.call(obj, 'action') ? existing.action : reqString(obj, 'action');
  if (action !== 'inspect' && action !== 'replace' && action !== 'inspect_and_replace') {
    throw new AppError(400, 'action must be inspect, replace, or inspect_and_replace.', 'validation');
  }
  const ruleStatus = existing && !Object.prototype.hasOwnProperty.call(obj, 'ruleStatus')
    ? existing.ruleStatus
    : (optString(obj, 'ruleStatus', 'draft') as 'draft' | 'proposed' | 'active' | 'retired');
  const measurements = Object.prototype.hasOwnProperty.call(obj, 'requiredMeasurements')
    ? obj.requiredMeasurements
    : existing?.requiredMeasurements ?? [];
  const signoffs = Object.prototype.hasOwnProperty.call(obj, 'requiredSignoffs')
    ? obj.requiredSignoffs
    : existing?.requiredSignoffs ?? [];
  if (!Array.isArray(measurements) || !Array.isArray(signoffs)) {
    throw new AppError(400, 'requiredMeasurements and requiredSignoffs must be arrays.', 'validation');
  }
  return {
    name: pickedString(obj, 'name', existing?.name),
    partId: pickedNullableString(obj, 'partId', existing?.partId ?? null),
    category: pickedOptionalString(obj, 'category', existing?.category ?? ''),
    action,
    lapInterval: nonNegative(pickedNumber(obj, 'lapInterval', existing?.lapInterval ?? null), 'lapInterval') ?? null,
    engineHourInterval: nonNegative(pickedNumber(obj, 'engineHourInterval', existing?.engineHourInterval ?? null), 'engineHourInterval') ?? null,
    calendarIntervalDays: nonNegative(pickedNumber(obj, 'calendarIntervalDays', existing?.calendarIntervalDays ?? null), 'calendarIntervalDays') ?? null,
    warningThresholdLaps: nonNegative(pickedNumber(obj, 'warningThresholdLaps', existing?.warningThresholdLaps ?? null), 'warningThresholdLaps') ?? null,
    warningThresholdHours: nonNegative(pickedNumber(obj, 'warningThresholdHours', existing?.warningThresholdHours ?? null), 'warningThresholdHours') ?? null,
    warningThresholdDays: nonNegative(pickedNumber(obj, 'warningThresholdDays', existing?.warningThresholdDays ?? null), 'warningThresholdDays') ?? null,
    criticalThresholdLaps: nonNegative(pickedNumber(obj, 'criticalThresholdLaps', existing?.criticalThresholdLaps ?? null), 'criticalThresholdLaps') ?? null,
    criticalThresholdHours: nonNegative(pickedNumber(obj, 'criticalThresholdHours', existing?.criticalThresholdHours ?? null), 'criticalThresholdHours') ?? null,
    criticalThresholdDays: nonNegative(pickedNumber(obj, 'criticalThresholdDays', existing?.criticalThresholdDays ?? null), 'criticalThresholdDays') ?? null,
    requiredMeasurements: measurements as MeasurementSpec[],
    requiredSignoffs: signoffs.map(String),
    procedureSource: pickedString(obj, 'procedureSource', existing?.procedureSource),
    procedureRevision: pickedString(obj, 'procedureRevision', existing?.procedureRevision),
    sourceType: pickedString(obj, 'sourceType', existing?.sourceType),
    policyText: pickedOptionalString(obj, 'policyText', existing?.policyText ?? ''),
    lifeRequirement: lifeRequirement(obj, existing?.lifeRequirement),
    ruleKind: ruleKind(obj, existing?.ruleKind),
    safetyCritical: Object.prototype.hasOwnProperty.call(obj, 'safetyCritical') ? readBoolean(obj, 'safetyCritical') : existing?.safetyCritical ?? false,
    ruleStatus,
    illustrativeDraft: Object.prototype.hasOwnProperty.call(obj, 'illustrativeDraft')
      ? readBoolean(obj, 'illustrativeDraft')
      : existing?.illustrativeDraft ?? false,
  };
}

function ruleKind(
  obj: Record<string, unknown>,
  existing: 'vehicle' | 'sealed_stud_set' | undefined,
): 'vehicle' | 'sealed_stud_set' {
  if (!Object.prototype.hasOwnProperty.call(obj, 'ruleKind')) return existing ?? 'vehicle';
  if (obj.ruleKind === 'sealed_stud_set' || obj.ruleKind === 'vehicle') return obj.ruleKind;
  throw new AppError(400, 'ruleKind must be vehicle or sealed_stud_set.', 'validation');
}

function lifeRequirement(
  obj: Record<string, unknown>,
  existing: 'not stated' | 'none required' | undefined,
): 'not stated' | 'none required' {
  if (!Object.prototype.hasOwnProperty.call(obj, 'lifeRequirement')) return existing ?? 'not stated';
  if (obj.lifeRequirement === 'none required' || obj.lifeRequirement === 'not stated') return obj.lifeRequirement;
  throw new AppError(400, 'lifeRequirement must be "none required" or "not stated".', 'validation');
}

function pickedOptionalString(obj: Record<string, unknown>, key: string, fallback: string): string {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null) return fallback;
  return optString(obj, key);
}

function pickedString(obj: Record<string, unknown>, key: string, fallback: string | undefined): string {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    if (fallback === undefined) throw new AppError(400, `${key} is required.`, 'validation');
    return fallback;
  }
  return reqString(obj, key);
}

function pickedNullableString(obj: Record<string, unknown>, key: string, fallback: string | null): string | null {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return fallback;
  if (obj[key] === null) return null;
  return reqString(obj, key);
}

function pickedNumber(obj: Record<string, unknown>, key: string, fallback: number | null): number | null {
  const value = readOptionalNumber(obj, key);
  if (value === undefined) return fallback;
  return value;
}

function blankToNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function nullableNumber(obj: Record<string, unknown>, key: string): number | null {
  const value = readOptionalNumber(obj, key);
  return value === undefined ? null : value;
}

function optionalDecisionLabel(obj: Record<string, unknown>): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, 'decisionLabel') || obj.decisionLabel === undefined) return undefined;
  const value = obj.decisionLabel;
  if (typeof value !== 'string') throw new AppError(400, 'decisionLabel must be a string.', 'validation');
  const trimmed = value.trim();
  if (!trimmed) throw new AppError(400, 'decisionLabel must not be empty.', 'validation');
  return trimmed;
}

function optionalId(obj: Record<string, unknown>, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined || obj[key] === '') return null;
  return reqString(obj, key);
}

function rejectUnlessAdmin(
  db: Store,
  user: User | null,
  action: string,
  entityType: string,
  entityId: string,
  message: string,
): User {
  const actor = requireUser(user);
  if (actor.role !== 'administrator') {
    audit(db, {
      actorUserId: actor.id,
      action,
      entityType,
      entityId,
      after: { status: 403 },
    });
    throw new AppError(403, message, 'forbidden');
  }
  return actor;
}

function adminEntityId(admin: { entity: string }, params: Record<string, string>): string {
  if (Object.prototype.hasOwnProperty.call(params, admin.entity)) return params[admin.entity];
  if (admin.entity === 'id') return params.id ?? params.key ?? admin.entity;
  return admin.entity;
}

function requireInventoryAdmin(db: Store, user: User | null, action: string, entityId: string, entityType = 'part'): User {
  const actor = requireUser(user);
  if (actor.role !== 'administrator') {
    audit(db, {
      actorUserId: actor.id,
      action,
      entityType,
      entityId,
      after: { status: 403 },
    });
    throw new AppError(403, 'Only an administrator can change inventory.', 'forbidden');
  }
  return actor;
}

function route(
  method: string,
  pathname: string,
  handler: Handler,
  admin?: { action: string; entityType?: string; entity: string; message?: string; rejectBeforeBody?: boolean },
  flags?: { signInBeforeBody?: boolean },
): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    `^${pathname.replace(/:([A-Za-z]+)/g, (_, key) => {
      keys.push(key);
      return '([^/]+)';
    })}$`,
  );
  return { method, pathname, pattern, keys, handler, admin, signInBeforeBody: flags?.signInBeforeBody };
}

function auditCrewForbidden(db: Store, user: User, route: Route, params: Record<string, string>): never {
  const admin = route.admin;
  if (!admin) throw new AppError(403, 'Only an administrator can do that.', 'forbidden');
  audit(db, {
    actorUserId: user.id,
    action: admin.action,
    entityType: admin.entityType ?? 'part',
    entityId: adminEntityId(admin, params),
    after: { status: 403 },
  });
  throw new AppError(403, admin.message ?? 'Only an administrator can change inventory.', 'forbidden');
}

function matchRoute(routes: Route[], method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
  for (const candidate of routes) {
    if (candidate.method !== method) continue;
    const match = candidate.pattern.exec(pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    candidate.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1]);
    });
    return { route: candidate, params };
  }
  return null;
}

function bearer(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || Array.isArray(header)) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() ?? null;
}

async function collectBody(req: http.IncomingMessage, limit: number): Promise<string | null> {
  if (req.method === 'GET' || req.method === 'DELETE') return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new AppError(413, 'Request body is too large.', 'payload_too_large');
    chunks.push(buffer);
  }
  if (size === 0) return null;
  return Buffer.concat(chunks).toString('utf8');
}

async function discardBody(req: http.IncomingMessage, limit: number): Promise<void> {
  await collectBody(req, limit);
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<unknown> {
  const text = await collectBody(req, limit);
  if (text === null) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, 'Request body must be JSON.', 'json');
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function camelize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
        key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        camelize(inner),
      ]),
    );
  }
  return value;
}

function serveStatic(pathname: string, res: http.ServerResponse): void {
  const base = publicDir;
  const relative = pathname.replace(/^\//, '');
  const requested = relative === '' ? 'index.html' : relative;
  const full = path.normalize(path.join(base, requested));
  if (full !== base && !full.startsWith(`${base}${path.sep}`)) {
    send(res, 400, { error: 'bad_path', message: 'That path is not available.' });
    return;
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    send(res, 404, { error: 'not_found', message: 'That file was not found.' });
    return;
  }
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.webmanifest': 'application/manifest+json',
    '.md': 'text/plain; charset=utf-8',
  };
  res.writeHead(200, { 'content-type': types[path.extname(full)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(full).pipe(res);
}
