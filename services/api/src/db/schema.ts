/**
 * The Pixel Index database schema.
 *
 * Every backend issue after this one is endpoints over these tables, so the
 * decisions that are awkward to change later are made here and explained here:
 *
 * - **Post-moderation.** `visibility` defaults to `public` on insert. There is no
 *   approval queue; the queue is the *report* queue.
 * - **Seed layouts have a real owner.** #18 loads git-versioned layouts that have
 *   no Discord account behind them. Rather than a nullable owner (which would
 *   force every permission check and join to handle null), they belong to a
 *   synthetic system user, with `author_display` carrying the human credit.
 * - **The audit log is append-only in the database**, not by convention. A
 *   trigger rejects UPDATE and DELETE, so "no update/delete path in application
 *   code" cannot rot into "someone added one".
 * - **Stats are denormalised from `@pixel-index/layout-core`.** `layoutStats()`
 *   is the single source of truth and is applied on every write, so a number in
 *   the gallery can never disagree with the layout beside it.
 */

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Postgres full-text search vector. Drizzle has no built-in for it. */
const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => 'tsvector',
});

/** Raw binary storage. Drizzle has no built-in `bytea` column type. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

// ── Enums ─────────────────────────────────────────────────────────────────

export const userRole = pgEnum('user_role', ['user', 'moderator', 'admin']);

/**
 * Why three states rather than a boolean:
 *
 * | state     | set by             | reversible | slug reserved | in public API |
 * |-----------|--------------------|------------|---------------|---------------|
 * | `public`  | —                  | —          | yes           | yes           |
 * | `hidden`  | owner or moderator | yes        | yes           | no            |
 * | `deleted` | owner or moderator | no         | yes           | no            |
 *
 * `deleted` is the single "gone for good" state (#72). There used to be a
 * separate moderator-only `removed`, but a moderator now reaches the exact
 * same irreversible outcome an owner does, through the same `DELETE`
 * endpoint (`manage.ts`), rather than a second value meaning the same thing
 * under a different name depending on who acted. A byte-identical resubmit
 * is allowed once a layout is `deleted`, even one a moderator deleted, same
 * as an owner's own self-delete — abuse of that is a Discord-membership
 * problem (losing submission rights), not something this enum enforces.
 *
 * `hidden` is reversible by either actor: a moderator can hide/unhide
 * anyone's layout (with a reason), and an owner can toggle their own layout
 * between public and hidden — including undoing a moderator's hide — with
 * no reason needed, since it is not a moderation action on their own content.
 *
 * The row always survives. Slugs stay reserved because slug reuse by a
 * different author is a quiet impersonation vector, and because the audit log
 * must keep pointing at something.
 */
export const layoutVisibility = pgEnum('layout_visibility', [
  'public',
  'hidden',
  'deleted',
]);

export const reportReason = pgEnum('report_reason', [
  'hate_symbol',
  'harassment',
  'sexual_content',
  'impersonation',
  'spam',
  'other',
]);

export const reportStatus = pgEnum('report_status', ['open', 'resolved', 'dismissed']);

export const auditTargetType = pgEnum('audit_target_type', [
  'layout',
  'user',
  'report',
  'asset',
  'apikey',
  'soundtrack',
]);

/**
 * #105: `custom_assets` is one polymorphic table for every uploadable kind,
 * not a table per kind — furniture-only columns (today, just `category`)
 * stay meaningful only for `assetKind: 'furniture'` rows.
 */
export const assetKindEnum = pgEnum('asset_kind', ['furniture', 'character', 'pet']);

/**
 * `builtin` rows are synced from the pinned `vendor/pixel-agents` webview
 * assets by `assets/builtinSync.ts`, not uploaded through `POST
 * /api/v1/assets` — `custom` is every row that endpoint has ever written.
 * Every row that existed before this column was added backfills to `custom`.
 */
export const assetSourceEnum = pgEnum('asset_source', ['builtin', 'custom']);

/**
 * Everything privileged that can happen, including owner actions — #9 requires
 * owner edits in the same log as moderator ones, so a layout's history is
 * reconstructable from this table alone.
 */
export const auditAction = pgEnum('audit_action', [
  'layout.create',
  'layout.update',
  'layout.replace',
  'layout.delete',
  'layout.hide',
  'layout.unhide',
  /**
   * Retired (#72): no code path writes these anymore — `removed` was folded
   * into `deleted`, so a moderator now records `layout.delete` like an owner
   * does. Kept in the enum only because the append-only audit log is never
   * rewritten; historical rows from before #72 still use them.
   */
  'layout.remove',
  'layout.restore',
  'layout.moderate_edit',
  /** Moderator-only (#29): a vanity slug assigned or changed via manage.ts's PATCH. */
  'layout.rename_slug',
  /**
   * Admin-only (#63): one row per layout created or overwritten by
   * `POST /api/v1/admin/backup/import`. Distinguishable from `layout.create` /
   * `layout.replace` because a bulk restore is a different kind of event to
   * audit than an individual owner's submission or edit, even when the
   * resulting row looks the same. Restored assets and soundtracks (#151) use
   * it too, told apart by `targetType`: an enum value of their own would need
   * a migration.
   */
  'layout.import',
  'report.create',
  'report.resolve',
  'report.dismiss',
  /** #101: a custom furniture asset published via POST /api/v1/assets. */
  'asset.create',
  /**
   * #125: owner or moderator, same "no silent moderation" reason rule as
   * `layout.delete` — sets `customAssets.deletedAt` rather than removing the
   * row, so `assetId` stays permanently reserved (see that column's comment).
   */
  'asset.delete',
  /** #101: a moderator-issued machine credential for bot-originated asset uploads. */
  'apikey.create',
  'apikey.revoke',
  /** A soundtrack (an office radio song code) published via POST /api/v1/soundtracks. */
  'soundtrack.create',
  /** Owner or moderator, the same soft delete and reason rule as `asset.delete`. */
  'soundtrack.delete',
]);

// ── Tables ────────────────────────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /**
     * The identity. Null only for the synthetic system user used by legacy
     * seed layouts — everything else about a user is cached Discord display data
     * that is allowed to go stale.
     */
    discordId: text('discord_id'),
    /** Stable account handle from Discord's `identify` scope. */
    username: text('username').notNull(),
    /** Nullable global display name from Discord. */
    globalName: text('global_name'),
    /** Nickname in the configured Pixel Index guild, when membership was last verified. */
    guildNickname: text('guild_nickname'),
    avatarUrl: text('avatar_url'),
    /**
     * The pixatar seed code (`px.…`) of this account's default avatar (#133),
     * drawn by `GET /api/v1/avatars/:seed.png` wherever `avatarUrl` is null.
     * Dealt once from the row's own `id` (avatars/defaults.ts), never from a
     * username or email, and then stored: a code keeps its character across
     * vendor bumps, the text it was dealt from may not. Set on insert;
     * backfill-avatar-seeds.ts fills rows from before the column, and never
     * rewrites one that is set.
     */
    avatarSeed: text('avatar_seed'),

    /** Last successfully derived capability cache; Discord/config is authoritative. */
    role: userRole('role').notNull().default('user'),

    /** Null until this account has been checked against a configured guild. */
    discordGuildMember: boolean('discord_guild_member'),
    discordMembershipCheckedAt: timestamp('discord_membership_checked_at', {
      withTimezone: true,
    }),

    /** Marks the seed owner. Excluded from user listings; cannot log in. */
    isSystem: boolean('is_system').notNull().default(false),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('users_discord_id_key').on(table.discordId),
    index('users_role_idx').on(table.role),
    // A real account must have a Discord id; only system users may lack one.
    check(
      'users_discord_id_required',
      sql`(${table.isSystem} = true) OR (${table.discordId} IS NOT NULL)`,
    ),
    check('users_system_cannot_login', sql`(${table.isSystem} = false) OR (${table.discordId} IS NULL)`),
  ],
);

export const layouts = pgTable(
  'layouts',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),

    /**
     * Always set. Bundled seeds use their real Discord-backed author. Legacy
     * or custom seeds may point at the system user and use `authorDisplay`.
     */
    authorUserId: uuid('author_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    authorDisplay: text('author_display'),

    /**
     * The exact bytes as uploaded or seeded, verbatim. This — not `layout` — is
     * what `GET /layouts/:slug/download` serves and what `sha256` is computed
     * over (#6). Postgres's `jsonb` type does not round-trip byte-identically:
     * it can reorder nothing, but it does collapse whitespace and normalise
     * number literals, so `JSON.stringify()` of the parsed column is not
     * guaranteed to reproduce what a contributor's own `sha256sum layout.json`
     * would produce. Keeping the raw text alongside the parsed column is what
     * makes "byte-for-byte what Pixel Agents exported" true rather than
     * aspirational.
     */
    raw: text('raw').notNull(),
    /** Parsed, for queries and future server-side validation (#8). Not what /download serves. */
    layout: jsonb('layout').notNull(),
    /** sha256 of `raw`. Public, so a third party can dedupe without re-downloading (#6). */
    sha256: text('sha256').notNull(),

    // ── Denormalised from layoutStats(). See the file header. ──
    cols: integer('cols').notNull(),
    rows: integer('rows').notNull(),
    /**
     * The occupied-footprint width/height — see `LayoutStats.visibleCols`.
     * `cols`/`rows` above is the declared canvas allocation and stays that;
     * these are what "size" means to a viewer, and what display, the
     * `largest` sort and the `size` filter actually use (#55).
     */
    visibleCols: integer('visible_cols').notNull().default(0),
    visibleRows: integer('visible_rows').notNull().default(0),
    furnitureCount: integer('furniture_count').notNull().default(0),
    areaCount: integer('area_count').notNull().default(0),
    petCount: integer('pet_count').notNull().default(0),
    carpetCount: integer('carpet_count').notNull().default(0),
    /** How many agents this layout can seat — see LayoutStats.seats. */
    seatCount: integer('seat_count').notNull().default(0),
    layoutRevision: integer('layout_revision').notNull().default(0),

    /** Which upstream it validated against, so #6 can warn a stale consumer. */
    pixelAgentsVersion: text('pixel_agents_version'),

    visibility: layoutVisibility('visibility').notNull().default('public'),
    /**
     * Why it is not public, surfaced to the owner via /me/layouts (#9). A user
     * whose layout disappeared deserves to know. The authoritative record is
     * still moderation_actions; this is the denormalised current reason.
     */
    visibilityReason: text('visibility_reason'),
    visibilityChangedAt: timestamp('visibility_changed_at', { withTimezone: true }),
    visibilityChangedBy: uuid('visibility_changed_by').references(() => users.id, {
      onDelete: 'set null',
    }),

    /** Generated, so it can never drift from the columns it indexes. */
    searchVector: tsvector('search_vector').generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(title, '') || ' ' || coalesce(description, ''))`,
    ),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('layouts_slug_key').on(table.slug),
    // Mirrors SLUG_RE in @pixel-index/layout-core. Enforced here too because a
    // bad slug is a permanent, linkable artifact.
    check('layouts_slug_format', sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]*$'`),
    check('layouts_sha256_format', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check('layouts_grid_positive', sql`${table.cols} > 0 AND ${table.rows} > 0`),

    // Every public read path filters on visibility first, so the indexes that
    // matter for #6 and #14 are partial. A partial index also stays small as
    // hidden and deleted rows accumulate.
    //
    // The "…_idx" sort indexes below all end in `id` as a tiebreaker. #6 uses
    // keyset (cursor) pagination — WHERE (sortCol, id) < (cursorVal, cursorId)
    // — rather than OFFSET, because OFFSET silently skips or repeats rows
    // under concurrent inserts; a stable cursor needs a total order, and
    // `sortCol` alone is not one (two layouts can share a createdAt or a
    // furniture count). Appending `id` makes each of these a fully covered
    // scan for its sort instead of a sort-then-filter.
    index('layouts_public_created_idx')
      .on(table.createdAt.desc(), table.id.desc())
      .where(sql`visibility = 'public'`),
    index('layouts_public_furniture_idx')
      .on(table.furnitureCount.desc(), table.id.desc())
      .where(sql`visibility = 'public'`),
    index('layouts_public_title_idx')
      .on(table.title, table.id)
      .where(sql`visibility = 'public'`),
    index('layouts_public_author_idx')
      .on(table.authorUserId)
      .where(sql`visibility = 'public'`),
    index('layouts_public_search_idx')
      .using('gin', table.searchVector)
      .where(sql`visibility = 'public'`),
    // #14's numeric range filters: size, furniture density, areas, pets.
    index('layouts_public_stats_idx')
      .on(table.furnitureCount, table.areaCount, table.petCount)
      .where(sql`visibility = 'public'`),
    index('layouts_public_size_idx')
      .on(table.cols, table.rows)
      .where(sql`visibility = 'public'`),

    // Owner dashboards (#9) list hidden rows too, so this one is not partial.
    index('layouts_author_idx').on(table.authorUserId),
    // Submission dedupe (#8) checks this before rendering anything.
    index('layouts_sha256_idx').on(table.sha256),
  ],
);

export const tags = pgTable(
  'tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('tags_name_key').on(table.name),
    // Same vocabulary rule as meta.schema.json's tag pattern.
    check('tags_name_format', sql`${table.name} ~ '^[a-z0-9][a-z0-9-]*$'`),
  ],
);

/** Join table, so filtering by tag is an index scan rather than a JSON scan. */
export const layoutTags = pgTable(
  'layout_tags',
  {
    layoutId: uuid('layout_id')
      .notNull()
      .references(() => layouts.id, { onDelete: 'cascade' }),
    tagId: uuid('tag_id')
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.layoutId, table.tagId] }),
    // The reverse direction: "every layout with this tag".
    index('layout_tags_tag_idx').on(table.tagId, table.layoutId),
  ],
);

/**
 * A custom uploaded asset (#101 furniture, #105 characters + pets) —
 * manifest + PNG(s) uploaded through `POST /api/v1/assets`, decoded into
 * whatever shape that `assetKind` needs at render time.
 *
 * One polymorphic table for all three kinds, not one table per kind (#105
 * decision): `category` is the only column that is furniture-specific —
 * `manifest`/`sprites`/`rawZip` are kind-agnostic containers whose *contents*
 * vary by kind (footprint/rotation-group data for furniture lives inside the
 * `manifest` jsonb blob, not in separate columns, so there was nothing else
 * to make conditional).
 *
 * No `visibility` column, unlike layouts: #101 explicitly decided there is
 * no moderator pre-publish review and deferred hide/delete to a later
 * version rather than carrying dead states up front. #125 fulfills that
 * deferral — see `deletedAt` below — with the minimal shape this actually
 * needs (deleted-or-not) instead of importing layouts' full
 * public/hidden/deleted enum for a feature with no public/hidden
 * distinction to make.
 *
 * Also holds the bundled Pixel Agents catalog (`source: 'builtin'`), synced
 * in by `assets/builtinSync.ts` at boot — see that file and
 * `docs/custom-assets.md`'s "Extending the gallery to built-in assets"
 * section. One table for both origins, not two, so `GET /api/v1/assets`
 * lists/filters/paginates across them uniformly.
 */
export const customAssets = pgTable(
  'custom_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    assetKind: assetKindEnum('asset_kind').notNull(),

    /**
     * The public identifier — post-collision-suffix. This is what the
     * browser/renderer catalog merge and every URL use. Furniture's id comes
     * from its own manifest; pixel-index assigns one for characters and pets
     * too (upstream has no id concept for either), because routes here are
     * always id-addressed regardless of what upstream itself needs.
     */
    assetId: text('asset_id').notNull(),
    /** What the uploader actually submitted, before any suffix — kept for audit. */
    requestedAssetId: text('requested_asset_id').notNull(),

    name: text('name').notNull(),
    /** Furniture only (one of the 7 upstream categories) — null for characters and pets. */
    category: text('category'),

    /**
     * The flattened, validated variant(s) for this asset, kind-shaped:
     * furniture is one entry per rotation/state/animation member
     * (`CatalogEntry`-shaped); character and pet are always a single-element
     * array. Always at least one element.
     */
    manifest: jsonb('manifest').notNull(),
    /**
     * Decoded sprite data, keyed by the ids in `manifest`. Furniture values
     * are a flat `string[][]` pixel grid; character values are
     * `{down,up,right}` frame arrays; pet values are
     * `{walkDown,idleDown,walkUp,idleUp,walkRight}` frame arrays — whatever
     * shape that kind's decode module produces and the renderer expects back.
     */
    sprites: jsonb('sprites').notNull(),
    /**
     * The original upload, verbatim — provenance, and a re-decode source if the pipeline ever changes.
     * Not published and not backed up: an asset restored from a backup has the rebuilt files here (#151).
     */
    rawZip: bytea('raw_zip').notNull(),

    authorUserId: uuid('author_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),

    /**
     * Real, user-facing semantic tags — orientation (`front`/`back`/`left`/
     * `right`/`side`, furniture only), `static`/`animated` (every asset has
     * at least one, can have both) and `interactable` (furniture only).
     * Computed by `assets/tags.ts` from `manifest` and denormalised here
     * (same reasoning as `layouts.furnitureCount`/`seatCount`, #48/#55) so
     * the multi-select facet filter (`GET /api/v1/assets`) is a real
     * `&&`/`@>` index scan, not an application-side scan over every row.
     * Applied on every write (`submit.ts`, `builtinSync.ts`); rows written
     * before this column existed are corrected by `db/backfill-asset-tags.ts`.
     */
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),

    /** See `assetSourceEnum`'s doc comment. */
    source: assetSourceEnum('source').notNull(),
    /**
     * The `vendor/pixel-agents.commit` SHA a `source: 'builtin'` row was
     * decoded from; always null for `source: 'custom'`. `builtinSync.ts`
     * compares this against the currently pinned commit to decide whether a
     * resync is needed at all, instead of re-decoding on every boot.
     */
    sourceCommit: text('source_commit'),

    /**
     * #125's whole soft-delete mechanism: null is live, set is gone. Owner
     * or moderator, via `DELETE /api/v1/assets/:assetId`
     * (`assets/manage.ts`) — never a hard `DELETE FROM`, because `assetId`
     * is embedded in every public URL (this route, `/download`,
     * `/sprite.png`, `/frames`, catalog merges) and must stay permanently
     * reserved once issued, the same reasoning `layouts.slug` never being
     * reused after a layout's `deleted` visibility already established.
     * Every public read (query.ts) filters this column to null; the
     * moderation-action row for the delete itself (`asset.delete`, above)
     * carries the reason, not a column here — there is no "why" to display
     * anywhere once a deleted asset already 404s for every visitor.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('custom_assets_asset_id_key').on(table.assetId),
    // Mirrors the id character set the manifest schema (external-assets.md)
    // and pixel-art-mcp's own `asset_id` validation both require.
    check('custom_assets_asset_id_format', sql`${table.assetId} ~ '^[A-Z][A-Z0-9_]*$'`),
    // Structural, not incidental (#105 decision #4): the DB itself refuses a
    // furniture row with no category or a character/pet row with one, rather
    // than relying on every write path to remember the rule.
    check(
      'custom_assets_category_by_kind',
      sql`(${table.assetKind} = 'furniture' AND ${table.category} IS NOT NULL) OR (${table.assetKind} <> 'furniture' AND ${table.category} IS NULL)`,
    ),
    // Same reasoning as custom_assets_category_by_kind: a builtin row is
    // meaningless without knowing which pin it came from, and a custom row
    // must never carry one — it would look like a stale builtin to
    // builtinSync.ts's no-op check otherwise.
    check(
      'custom_assets_source_commit_by_source',
      sql`(${table.source} = 'builtin' AND ${table.sourceCommit} IS NOT NULL) OR (${table.source} = 'custom' AND ${table.sourceCommit} IS NULL)`,
    ),
    // Defense in depth alongside assets/manage.ts's own 403: a builtin row
    // is synced from the read-only vendor pin, never user content, so it
    // can never be soft-deleted even if a future write path forgets the
    // application-level check this table's other rows rely on.
    check(
      'custom_assets_builtin_never_deleted',
      sql`${table.source} = 'custom' OR ${table.deletedAt} IS NULL`,
    ),
    index('custom_assets_author_idx').on(table.authorUserId),
    index('custom_assets_public_created_idx').on(table.createdAt.desc(), table.id.desc()),
    index('custom_assets_category_idx').on(table.category),
    index('custom_assets_kind_idx').on(table.assetKind),
    index('custom_assets_source_idx').on(table.source),
    index('custom_assets_deleted_idx').on(table.deletedAt),
    // GIN so the facet filter's `&&`/`@>` conditions (query.ts) are index
    // scans, not sequential scans over every asset.
    index('custom_assets_tags_idx').using('gin', table.tags),
  ],
);

/**
 * A soundtrack: one Pixel Agents office radio tune, published to showcase it.
 *
 * The radio composes every tune from three numbers (mood, root, seed), and
 * a **song code** (`TOWN-5-8F3A21C0`) is exactly those, so the code *is*
 * the tune — there is no audio to store and nothing to import but the text
 * itself, pasted into the radio's settings (upstream's `music/songCode.ts`).
 * That is why this is its own small table and not a `custom_assets` kind:
 * none of that table's sprite/manifest/zip machinery has anything to hold.
 * `mood` is the code's first part, denormalised for the gallery's filter.
 */
export const soundtracks = pgTable(
  'soundtracks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Canonical (upper case, the seed as 8 hex digits) — see `soundtracks/songCode.ts`. */
    code: text('code').notNull(),
    mood: text('mood').notNull(),
    /** The publisher's own title; the tune's composed name is derived from the code where it's shown. */
    title: text('title'),
    authorUserId: uuid('author_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** Null is live, set is gone — owner or moderator, the same rule as `custom_assets.deletedAt`. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('soundtracks_code_format', sql`${table.code} ~ '^[A-Z]+-[0-9]-[0-9A-F]{8}$'`),
    // One showcase entry per tune per publisher; a deleted one frees the tune to be published again.
    uniqueIndex('soundtracks_author_code_key')
      .on(table.authorUserId, table.code)
      .where(sql`${table.deletedAt} IS NULL`),
    index('soundtracks_public_created_idx').on(table.createdAt.desc(), table.id.desc()),
    index('soundtracks_author_idx').on(table.authorUserId),
  ],
);

export const reports = pgTable(
  'reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    layoutId: uuid('layout_id')
      .notNull()
      .references(() => layouts.id, { onDelete: 'cascade' }),

    /**
     * Null for anonymous reports. #10 decides whether to accept them; the schema
     * supports both so that decision does not need a migration.
     */
    reporterUserId: uuid('reporter_user_id').references(() => users.id, { onDelete: 'set null' }),
    /**
     * Lets anonymous reporting be rate-limited without storing an IP address.
     * Hash with a server-side secret, never a bare IP.
     */
    reporterIpHash: text('reporter_ip_hash'),

    reason: reportReason('reason').notNull(),
    detail: text('detail'),

    status: reportStatus('status').notNull().default('open'),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolutionNote: text('resolution_note'),

    createdAt: createdAt(),
  },
  (table) => [
    // The moderator queue: open reports, oldest first.
    index('reports_open_idx')
      .on(table.createdAt)
      .where(sql`status = 'open'`),
    index('reports_layout_idx').on(table.layoutId, table.createdAt.desc()),
    check(
      'reports_resolution_consistent',
      sql`(${table.status} = 'open') = (${table.resolvedAt} IS NULL)`,
    ),
  ],
);

/**
 * Append-only audit log. Enforced by a trigger in migration 0001, not by
 * convention — see the file header.
 *
 * **Neither `targetId` nor `actorUserId` is a foreign key**, and that is
 * deliberate: history has to outlive whatever it describes. A removal that
 * erased its own evidence would defeat the purpose, and — less obviously — an
 * `ON DELETE SET NULL` reference is itself an UPDATE, which the append-only
 * trigger rejects. With a real FK, deleting any user who had ever moderated
 * anything would fail outright.
 *
 * The cost is no referential integrity on either column; `actorLabel` and the
 * `before`/`after` snapshots are what keep a row legible after its subjects are
 * gone. Reconstructing a layout's history means selecting on
 * (targetType='layout', targetId) ordered by createdAt.
 */
export const moderationActions = pgTable(
  'moderation_actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /** Null for actions taken by migrations or the seeder. No FK — see above. */
    actorUserId: uuid('actor_user_id'),
    /** Who it was, in words, so the row survives the account being deleted. */
    actorLabel: text('actor_label'),

    action: auditAction('action').notNull(),
    targetType: auditTargetType('target_type').notNull(),
    targetId: uuid('target_id').notNull(),

    /** Required for every moderator action; #10 rejects a hide without one. */
    reason: text('reason'),
    before: jsonb('before'),
    after: jsonb('after'),

    createdAt: createdAt(),
  },
  (table) => [
    index('moderation_actions_target_idx').on(
      table.targetType,
      table.targetId,
      table.createdAt,
    ),
    index('moderation_actions_actor_idx').on(table.actorUserId, table.createdAt.desc()),
  ],
);

/**
 * Refresh tokens for the bearer-token session (#7, ADR 0001 decision 10).
 *
 * Never stores a usable token — only `tokenHash`, sha256 of the raw value the
 * client holds, so a database dump alone cannot be replayed as a session.
 *
 * `familyId` links every token descended from one login through rotation.
 * Refreshing sets `rotatedToId` on the token just spent and issues a new row
 * in the same family. A refresh request presenting a token that already has
 * `rotatedToId` set is a stolen-and-reused token: the app revokes the whole
 * family, not just that one row, because at that point neither the attacker's
 * nor the legitimate holder's copy can be trusted to be the "real" one.
 *
 * `rotatedToId` is deliberately not a foreign key — Drizzle self-references
 * add real friction for a link that is never queried by join, only compared
 * for presence, and the security property it encodes (detecting reuse) does
 * not depend on referential integrity.
 */
export const authRefreshTokens = pgTable(
  'auth_refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    familyId: uuid('family_id').notNull(),
    rotatedToId: uuid('rotated_to_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('auth_refresh_tokens_token_hash_key').on(table.tokenHash),
    index('auth_refresh_tokens_family_idx').on(table.familyId),
    index('auth_refresh_tokens_user_idx').on(table.userId),
    check('auth_refresh_tokens_hash_format', sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * A moderator-issued machine credential (#101) — lets a Discord bot (the
 * `animator` cog) authenticate `POST /api/v1/assets` as a service, not a
 * human. Same shape as `authRefreshTokens` and the same reason: only
 * `keyHash` (sha256 of the value the caller holds) is ever persisted, so a
 * database dump alone can never be replayed as a working key.
 *
 * No `expiresAt` — unlike a refresh token, a bot credential is meant to be
 * long-lived; revocation (`revokedAt`) is the only way out, same as this
 * table's own precedent for "gone for good" state, `layouts.visibility =
 * 'deleted'`: the row survives, only the capability to use it does not.
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Which moderator minted this key — audit trail, not an authorization check. */
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** A human label ("animator bot"), shown back in the moderator UI — never the key itself. */
    label: text('label').notNull(),
    keyHash: text('key_hash').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('api_keys_key_hash_key').on(table.keyHash),
    check('api_keys_hash_format', sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`),
    index('api_keys_created_by_idx').on(table.createdByUserId),
  ],
);

/**
 * A user's retained Discord OAuth grant. Tokens are AES-256-GCM ciphertext;
 * the key is supplied only to the API process and never stored in Postgres.
 */
export const discordOauthGrants = pgTable('discord_oauth_grants', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  encryptedAccessToken: text('encrypted_access_token').notNull(),
  encryptedRefreshToken: text('encrypted_refresh_token').notNull(),
  accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }).notNull(),
  scopes: text('scopes').notNull(),
  updatedAt: updatedAt(),
});

/**
 * The one-time code used to hand a freshly-minted session to the SPA.
 *
 * `/callback` is a full top-level navigation landing on the API's own origin —
 * there is no SPA JavaScript running there to receive tokens directly, and
 * putting the real access/refresh tokens in a 302's query string would leak
 * them into browser history and any access log between here and the frontend.
 * Instead the callback redirects to the frontend with a single-use code; the
 * SPA immediately exchanges it over a normal CORS `fetch`, which is where the
 * tokens actually appear in a response body for the first time.
 *
 * 60 seconds is generous for "the browser finishes one more redirect and the
 * SPA's landing script runs" and stingy for anything else.
 */
export const authLoginCodes = pgTable(
  'auth_login_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    codeHash: text('code_hash').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('auth_login_codes_code_hash_key').on(table.codeHash),
    check('auth_login_codes_hash_format', sql`${table.codeHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Layout = typeof layouts.$inferSelect;
export type NewLayout = typeof layouts.$inferInsert;
export type CustomAsset = typeof customAssets.$inferSelect;
export type Soundtrack = typeof soundtracks.$inferSelect;
export type NewCustomAsset = typeof customAssets.$inferInsert;
export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;
export type Tag = typeof tags.$inferSelect;
export type Report = typeof reports.$inferSelect;
export type NewReport = typeof reports.$inferInsert;
export type ModerationAction = typeof moderationActions.$inferSelect;
export type NewModerationAction = typeof moderationActions.$inferInsert;
export type AuthRefreshToken = typeof authRefreshTokens.$inferSelect;
export type NewAuthRefreshToken = typeof authRefreshTokens.$inferInsert;
export type DiscordOauthGrant = typeof discordOauthGrants.$inferSelect;
export type NewDiscordOauthGrant = typeof discordOauthGrants.$inferInsert;
export type AuthLoginCode = typeof authLoginCodes.$inferSelect;
export type NewAuthLoginCode = typeof authLoginCodes.$inferInsert;
