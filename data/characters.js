/**
 * characters.js — Character profile CRUD + stat storage
 * All character profiles are stored per-chat in chat_metadata.rst.characters
 */

import {
    getCharacters,
    getCharacter as getStoredCharacter,
    saveCharacter,
    deleteCharacterData,
    saveAllCharacters,
    getSettings,
    getFolders,
    saveFolders,
} from "./storage.js";
import { getNameMatchKeys, getNameWordSignature, getNameTokens, buildIdentityRegistry } from "../lib/nameIdentity.js";

// Re-export storage functions needed by the UI layer
export { getFolders, saveFolders };

// ─── Constants ────────────────────────────────────────────

export const STAT_CATEGORIES = ["platonic", "romantic", "sexual"];
export const STAT_NAMES = ["trust", "openness", "support", "affection"];
export const MAX_UPDATE_LOG = 6;

// ─── Factory ──────────────────────────────────────────────

/**
 * Create a blank stat block with all 12 stats set to 0.
 * @returns {object}
 */
export function createBlankStats() {
    const stats = {};
    for (const cat of STAT_CATEGORIES) {
        stats[cat] = {};
        for (const stat of STAT_NAMES) {
            stats[cat][stat] = 0;
        }
    }
    return stats;
}

/**
 * Create a per-character visibility map for relationship stat categories.
 * These flags control whether a category is injected into the main prompt AND
 * whether RST internal LLM passes may see/modify/lock that category.
 * true = visible/active, false = hidden/ignored by LLMs.
 */
export function createBlankStatCategoryVisibility() {
    const visibility = {};
    for (const cat of STAT_CATEGORIES) {
        visibility[cat] = true;
    }
    return visibility;
}

/**
 * Backfill/normalize category visibility for older profiles.
 * Defaults to all categories visible so existing behavior is preserved.
 */
export function ensureStatCategoryVisibility(profile) {
    if (!profile) return createBlankStatCategoryVisibility();
    if (!profile.statCategoryVisibility || typeof profile.statCategoryVisibility !== "object" || Array.isArray(profile.statCategoryVisibility)) {
        profile.statCategoryVisibility = createBlankStatCategoryVisibility();
    }
    for (const cat of STAT_CATEGORIES) {
        if (typeof profile.statCategoryVisibility[cat] !== "boolean") {
            profile.statCategoryVisibility[cat] = true;
        }
    }
    // Drop obsolete keys to keep exports tidy.
    for (const key of Object.keys(profile.statCategoryVisibility)) {
        if (!STAT_CATEGORIES.includes(key)) delete profile.statCategoryVisibility[key];
    }
    return profile.statCategoryVisibility;
}

export function isStatCategoryVisible(profile, cat) {
    if (!STAT_CATEGORIES.includes(cat)) return false;
    const visibility = ensureStatCategoryVisibility(profile);
    return visibility[cat] !== false;
}

export function getVisibleStatCategories(profile) {
    ensureStatCategoryVisibility(profile);
    return STAT_CATEGORIES.filter((cat) => isStatCategoryVisible(profile, cat));
}

/**
 * Create a blank hard-lock map mirroring the stats shape.
 * Each entry is { cap: number|null, reason: string }.
 *   cap = null  -> no lock on this stat
 *   cap = N     -> this stat cannot rise above N through normal growth.
 *                  A critical change can push past it and RAISE the cap to the
 *                  new value (requiring a further critical to climb again).
 * A lock may also have a negative-direction floor via capLow (optional).
 */
export function createBlankLocks() {
    const locks = {};
    for (const cat of STAT_CATEGORIES) {
        locks[cat] = {};
        for (const stat of STAT_NAMES) {
            locks[cat][stat] = { cap: null, reason: "" };
        }
    }
    return locks;
}

export const HARD_LOCK_PRESSURE_MAX = 5;

/**
 * Create a blank pressure object for a hard lock. Pressure tracks EVIDENCE that
 * a character is acting against the psychological reason behind the lock. It
 * never raises the stat itself — at max it flags the lock for user review.
 *   value        0..max evidence level
 *   max          ceiling (default 5)
 *   reason       prose for the latest pressure change
 *   lastUpdated  timestamp of last change
 *   needsReview  true once value hits max
 *   recommendation  LLM-proposed review object (or null)
 *   history      past cap changes earned through pressure, so the LLM knows the
 *                cap was not always its current value and why it moved.
 */
export function createBlankPressure() {
    return {
        value: 0,
        max: HARD_LOCK_PRESSURE_MAX,
        reason: "",
        lastUpdated: 0,
        needsReview: false,
        recommendation: null,
        history: [],
    };
}

/**
 * Ensure a hard-lock entry has a pressure object IF it has a cap. Lockless
 * stats stay lean (no pressure attached). Returns the (possibly updated) entry.
 */
export function ensurePressure(lockEntry) {
    if (!lockEntry || typeof lockEntry.cap !== "number") return lockEntry;
    if (!lockEntry.pressure || typeof lockEntry.pressure !== "object") {
        lockEntry.pressure = createBlankPressure();
    } else {
        // Backfill any missing fields on an older pressure object.
        const p = lockEntry.pressure;
        if (typeof p.value !== "number") p.value = 0;
        if (typeof p.max !== "number") p.max = HARD_LOCK_PRESSURE_MAX;
        if (typeof p.reason !== "string") p.reason = "";
        if (typeof p.lastUpdated !== "number") p.lastUpdated = 0;
        if (typeof p.needsReview !== "boolean") p.needsReview = false;
        if (!("recommendation" in p)) p.recommendation = null;
        if (!Array.isArray(p.history)) p.history = [];
    }
    return lockEntry;
}

/**
 * Create a blank SOFT-lock map mirroring the stats shape.
 * Each entry is { cap: number|null, condition: string, progress: string, met: boolean }.
 *   cap = null      -> no soft lock on this stat
 *   cap = N         -> growth is blocked above N UNTIL the condition is met,
 *                      then the stat AUTO-unlocks and normal growth resumes.
 *   condition       -> the LLM-defined requirement to unlock (prose).
 *   progress        -> the LLM's running prose notes toward the condition.
 *   met             -> once true, the lock is satisfied and no longer gates growth.
 * Unlike hard locks, a soft lock is not broken by a critical — it is removed by
 * fulfilling its narrative condition.
 */
export function createBlankSoftLocks() {
    const locks = {};
    for (const cat of STAT_CATEGORIES) {
        locks[cat] = {};
        for (const stat of STAT_NAMES) {
            locks[cat][stat] = { cap: null, condition: "", progress: "", met: false, setAtScene: 0 };
        }
    }
    return locks;
}

export const SOFT_LOCK_COOLDOWN_SCENES = 5;

/**
 * Determine whether a character can receive a NEW soft lock right now.
 * Two gates:
 *   1. CAP: at most ONE active (unmet) soft lock per character at a time.
 *   2. COOLDOWN: at least SOFT_LOCK_COOLDOWN_SCENES closed scenes must have
 *      passed since the most recent soft lock was set or resolved.
 * @param {object} profile
 * @param {number} currentSceneCount - getClosedSceneCount() at evaluation time
 * @returns {{ allowed: boolean, reason: string, activeStat: string|null }}
 */
export function getSoftLockAvailability(profile, currentSceneCount) {
    if (!profile || !profile.softLocks) return { allowed: false, reason: "no profile", activeStat: null, slotsFree: 0 };
    // Configurable ceiling: 1-3 simultaneous active soft locks per character.
    // This is a MAX, not a target — the model is told to use 0..max as fitting.
    let maxActive = 1;
    try {
        const s = getSettings();
        if (s?.softLocks?.maxActive) maxActive = Math.max(1, Math.min(3, s.softLocks.maxActive));
    } catch (e) { /* default 1 */ }

    let activeCount = 0;
    let activeStat = null;
    let lastSetAt = 0;
    for (const cat of STAT_CATEGORIES) {
        for (const stat of STAT_NAMES) {
            const sl = profile.softLocks[cat]?.[stat];
            if (!sl || typeof sl.cap !== 'number') continue;
            if (!sl.met) { activeCount++; activeStat = `${cat}.${stat}`; }
            if (typeof sl.setAtScene === 'number') lastSetAt = Math.max(lastSetAt, sl.setAtScene);
        }
    }
    const slotsFree = Math.max(0, maxActive - activeCount);
    if (slotsFree <= 0) {
        return { allowed: false, reason: `at the soft-lock limit (${maxActive})`, activeStat, slotsFree: 0 };
    }
    const elapsed = currentSceneCount - lastSetAt;
    if (lastSetAt > 0 && elapsed < SOFT_LOCK_COOLDOWN_SCENES) {
        return { allowed: false, reason: `cooldown: ${SOFT_LOCK_COOLDOWN_SCENES - elapsed} more scene(s)`, activeStat, slotsFree: 0 };
    }
    return { allowed: true, reason: "", activeStat: null, slotsFree };
}

/**
 * Create a new character profile.
 * Checks for name collisions (same words in different order) and warns.
 * @param {string} name - Character display name
 * @param {object} [options] - Optional overrides
 * @returns {object} The new profile
 */
function buildCharacterProfile(name, options = {}) {
    const id = generateCharacterId(name);
    return {
        id,
        name,
        nameAliases: options.nameAliases || [],
        description: options.description || "",
        notes: options.notes || "",
        source: options.source || "manual",
        folderId: options.folderId || null,
        avatar: options.avatar || null,
        stats: options.stats || createBlankStats(),
        hardLocks: options.hardLocks || createBlankLocks(),
        softLocks: options.softLocks || createBlankSoftLocks(),
        suppressDescriptionInjection: options.suppressDescriptionInjection || false,
        suppressNotesInjection: options.suppressNotesInjection || false,
        statCategoryVisibility: options.statCategoryVisibility || createBlankStatCategoryVisibility(),
        dynamicTitle: options.dynamicTitle || "",
        narrativeSummary: options.narrativeSummary || "",
        relationshipMilestones: Array.isArray(options.relationshipMilestones) ? options.relationshipMilestones : [],
        relationshipConditions: Array.isArray(options.relationshipConditions) ? options.relationshipConditions : [],
        updateLog: Array.isArray(options.updateLog) ? options.updateLog : [],
    };
}

/**
 * Build an automatic-discovery profile without writing it into chat metadata.
 * The same identity guards as createCharacter() are applied, so staged discovery
 * cannot manufacture a duplicate while it waits for user approval.
 * @param {string} name
 * @param {object} [options]
 * @returns {object|null}
 */
export function createCharacterDraft(name, options = {}) {
    const id = generateCharacterId(name);
    const existing = getStoredCharacter(id);
    if (existing) return existing;

    const automatic = options.source === "auto_generated" || options.automatic === true;
    if (automatic) {
        const identity = resolveAutomaticCreationIdentity(name);
        if (identity.status === "match") return identity.character;
        if (identity.status === "ambiguous") {
            const ids = identity.candidates.map((candidate) => `${candidate.name} (${candidate.id})`).join(", ");
            console.error(`[RST/Identity] Ambiguous automatic identity "${name}" matched multiple established profiles: ${ids}. Creation blocked.`);
            return null;
        }
    }
    return buildCharacterProfile(name, options);
}

/**
 * Create a new character profile.
 * Checks for name collisions (same words in different order) and warns.
 * @param {string} name - Character display name
 * @param {object} [options] - Optional overrides
 * @returns {object|null} The new or existing profile
 */
export function createCharacter(name, options = {}) {
    const automatic = options.source === "auto_generated" || options.automatic === true;
    if (!automatic) {
        const similar = findCharacterBySimilarName(name);
        if (similar && generateCharacterId(name) !== similar.id) {
            console.warn(`[RST] Name collision detected: "${name}" is similar to existing character "${similar.name}" (id=${similar.id})`);
            toastr?.warning?.(
                `A character with a similar name already exists: "${similar.name}". Consider using that profile instead of creating a duplicate.`,
                "RST Name Collision",
                { timeOut: 8000, closeButton: true }
            );
        }
    }

    const profile = createCharacterDraft(name, options);
    if (!profile) return null;
    const existing = getStoredCharacter(profile.id);
    if (existing) return existing;
    saveCharacter(profile.id, profile);
    return profile;
}

function identityDebug(message) {
    try {
        if (getSettings()?.debug) console.debug(`[RST/Identity] ${message}`);
    } catch (_) {
        // Identity diagnostics must never affect profile creation.
    }
}

function profileHasMeaningfulIdentityState(profile) {
    if (!profile || typeof profile !== "object") return false;
    if (Array.isArray(profile.updateLog) && profile.updateLog.length) return true;
    if (Array.isArray(profile.relationshipMilestones) && profile.relationshipMilestones.length) return true;
    if (Array.isArray(profile.relationshipConditions) && profile.relationshipConditions.length) return true;
    if (String(profile.description || "").trim() || String(profile.notes || "").trim()
        || String(profile.dynamicTitle || "").trim() || String(profile.narrativeSummary || "").trim()) return true;
    for (const category of Object.values(profile.stats || {})) {
        if (!category || typeof category !== "object") continue;
        if (Object.values(category).some((value) => Number(value) !== 0)) return true;
    }
    return false;
}

// Automatic discovery often sees a more decorated or more complete rendering
// of a name than the profile was originally saved under (for example an
// existing `Alex` profile later appearing as `Alex Morgan`, or `Morgan-sensei`).
// Treat only edge-position honorific/title tokens as decoration so matching is
// conservative and never strips arbitrary middle-name words.
const IDENTITY_PREFIX_DECORATORS = new Set([
    "sensei", "senpai", "sempai", "hakase",
    "mr", "mrs", "ms", "miss", "dr", "prof", "professor",
    "lord", "lady", "sir", "dame", "oyabun",
    "captain", "commander", "chief", "lieutenant",
    "taicho", "taichou", "fukutaicho", "fukutaichou",
]);
const IDENTITY_SUFFIX_DECORATORS = new Set([
    "san", "sama", "kun", "chan", "dono",
    "sensei", "senpai", "sempai", "kohai", "kouhai", "hakase",
    "taicho", "taichou", "fukutaicho", "fukutaichou",
]);

function getIdentityTokenInfo(name) {
    const tokens = getNameTokens(name);
    if (tokens.length <= 1) return { tokens, coreTokens: tokens, hadDecorator: false };

    let start = 0;
    let end = tokens.length;
    let hadDecorator = false;
    while (start < end - 1 && IDENTITY_PREFIX_DECORATORS.has(tokens[start])) {
        start += 1;
        hadDecorator = true;
    }
    while (end - start > 1 && IDENTITY_SUFFIX_DECORATORS.has(tokens[end - 1])) {
        end -= 1;
        hadDecorator = true;
    }
    const coreTokens = tokens.slice(start, end);
    return { tokens, coreTokens: coreTokens.length ? coreTokens : tokens, hadDecorator };
}

function tokenSignature(tokens) {
    return [...tokens].sort().join(" ");
}

/**
 * Resolve a name for AUTOMATIC creation only. This is deliberately private so
 * the public module contract stays compatible with v0.1.27 and older cached
 * callers. Blank historical auto-generated duplicates never outvote one richer
 * canonical profile.
 */
function resolveAutomaticCreationIdentity(query) {
    const all = getAllCharacters();
    const queryKeys = new Set(getNameMatchKeys(query));
    if (queryKeys.size === 0) return { status: "none", character: null, candidates: [], method: null };
    const querySignature = getNameWordSignature(query);
    const queryTokens = getNameTokens(query);
    const queryIdentity = getIdentityTokenInfo(query);
    const variantsFor = (character) => [character.name, ...(Array.isArray(character.nameAliases) ? character.nameAliases : [])];

    const classify = (matches, method, allowCanonicalTieBreak = true) => {
        const unique = [...new Map(matches.map((character) => [character.id, character])).values()];
        if (unique.length === 1) return { status: "match", character: unique[0], candidates: unique, method };
        if (unique.length > 1) {
            const meaningful = allowCanonicalTieBreak ? unique.filter(profileHasMeaningfulIdentityState) : [];
            if (meaningful.length === 1) {
                return { status: "match", character: meaningful[0], candidates: unique, method: `${method}_canonical_state` };
            }
            return { status: "ambiguous", character: null, candidates: unique, method };
        }
        return null;
    };

    const exact = all.filter((character) => variantsFor(character).some((variant) =>
        getNameMatchKeys(variant).some((key) => queryKeys.has(key)),
    ));
    let result = classify(exact, "exact_or_alias");
    if (result) return result;

    if (queryTokens.length > 1) {
        const reordered = all.filter((character) => variantsFor(character).some((variant) =>
            querySignature && getNameWordSignature(variant) === querySignature,
        ));
        result = classify(reordered, "word_signature");
        if (result) return result;

        // Symmetric short/full-name guard: an established profile saved only as
        // `Alex` must not spawn a second profile when the model later emits
        // `Alex Morgan`. This weaker match never uses the canonical-state tie
        // breaker; multiple possible short identities fail closed.
        const expandedShort = all.filter((character) => variantsFor(character).some((variant) => {
            const variantTokens = getNameTokens(variant);
            return variantTokens.length === 1 && queryTokens.includes(variantTokens[0]);
        }));
        result = classify(expandedShort, "short_profile_expansion", false);
        if (result) return result;
    }

    // Honorific/title decoration is another common rediscovery shape. Only run
    // this pass when the QUERY actually contained a recognized edge decorator,
    // so ordinary multi-word names are not over-collapsed.
    if (queryIdentity.hadDecorator && queryIdentity.coreTokens.length) {
        const coreSignature = tokenSignature(queryIdentity.coreTokens);
        const decoratedMatches = all.filter((character) => variantsFor(character).some((variant) => {
            const variantCore = getIdentityTokenInfo(variant).coreTokens;
            if (queryIdentity.coreTokens.length === 1) return variantCore.includes(queryIdentity.coreTokens[0]);
            return variantCore.length === queryIdentity.coreTokens.length && tokenSignature(variantCore) === coreSignature;
        }));
        result = classify(decoratedMatches, "decorated_identity", false);
        if (result) return result;
    }

    if (queryTokens.length === 1) {
        const token = queryTokens[0];
        const tokenMatches = all.filter((character) => variantsFor(character).some((variant) =>
            getNameTokens(variant).includes(token),
        ));
        result = classify(tokenMatches, "unique_token");
        if (result) return result;
    }

    return { status: "none", character: null, candidates: [], method: null };
}

/**
 * Generate a stable character ID from a name.
 * @param {string} name
 * @returns {string}
 */
function generateCharacterId(name) {
    const normalized = name
        .toLowerCase()
        .trim()
        .replace(/\s+/g, "_")
        .replace(/[^a-z0-9_]/g, "");
    // Add a short hash for uniqueness
    const hash = simpleHash(name);
    return `char_${normalized}_${hash}`;
}

/**
 * Simple string hash for generating unique IDs.
 * @param {string} str
 * @returns {string} 4-char hex string
 */
function simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash |= 0; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(16).slice(0, 4).padStart(4, "0");
}

// ─── Read Operations ──────────────────────────────────────

/**
 * Get a character profile by ID.
 * @param {string} charId
 * @returns {object|null}
 */
export function getCharacterProfile(charId) {
    return normalizeProfileLocks(getStoredCharacter(charId));
}

/**
 * Ensure a profile has the hardLocks map (added in the locks feature). Older
 * saved profiles predate this field; fill it in on read so the rest of the
 * code can assume it exists. Non-destructive — only adds missing structure.
 */
function normalizeProfileLocks(profile) {
    if (!profile) return profile;
    ensureStatCategoryVisibility(profile);

    if (!profile.hardLocks) {
        profile.hardLocks = createBlankLocks();
    } else {
        for (const cat of STAT_CATEGORIES) {
            if (!profile.hardLocks[cat]) profile.hardLocks[cat] = {};
            for (const stat of STAT_NAMES) {
                if (!profile.hardLocks[cat][stat]) {
                    profile.hardLocks[cat][stat] = { cap: null, reason: "" };
                }
            }
        }
    }
    // Attach/backfill pressure on every hard lock that has a cap (migration for
    // existing locked characters). Lockless stats stay lean.
    for (const cat of STAT_CATEGORIES) {
        for (const stat of STAT_NAMES) {
            const e = profile.hardLocks[cat]?.[stat];
            if (e && typeof e.cap === "number") ensurePressure(e);
        }
    }
    if (!Array.isArray(profile.relationshipMilestones)) profile.relationshipMilestones = [];
    if (!Array.isArray(profile.relationshipConditions)) profile.relationshipConditions = [];

    // Soft locks (added later) — same backfill treatment.
    if (!profile.softLocks) {
        profile.softLocks = createBlankSoftLocks();
    } else {
        for (const cat of STAT_CATEGORIES) {
            if (!profile.softLocks[cat]) profile.softLocks[cat] = {};
            for (const stat of STAT_NAMES) {
                if (!profile.softLocks[cat][stat]) {
                    profile.softLocks[cat][stat] = { cap: null, condition: "", progress: "", met: false, setAtScene: 0 };
                }
            }
        }
    }
    return profile;
}

/**
 * Get all character profiles as an array.
 * @returns {Array<object>}
 */
export function getAllCharacters() {
    const map = getCharacters();
    return Object.values(map).map(normalizeProfileLocks);
}

/**
 * Find a character by exact name (case-insensitive), then aliases, then fuzzy.
 * Falls through progressively: exact match → alias match → word-set match → substring match.
 * @param {string} name
 * @returns {object|null}
 */
export function findCharacterByName(name) {
    const all = getAllCharacters();
    return resolveUniqueCharacterIdentity(all, name, true);
}

/**
 * Find a character by fuzzy name matching, honoring exact identity ownership first.
 * Useful when comparing detected names against known names.
 * Uses word-set + substring matching + alias expansion.
 * @param {string} name
 * @returns {object|null}
 */
export function findCharacterByFuzzyName(name) {
    const all = getAllCharacters();
    return resolveUniqueCharacterIdentity(all, name, false);
}

function resolveUniqueCharacterIdentity(all, query, allowExact) {
    // No exact-alias preference or fuzzy fallback may bypass the ownership
    // registry. A canonical token and another profile's alias are peers.
    const registry = buildIdentityRegistry(all);
    const ownership = registry.lookup(query);
    if (ownership.status === "ambiguous") return null;
    if (ownership.status === "unique") return all.find(p => p.id === ownership.ids[0]) || null;
    if (registry.lookupKnown(query).status === "ambiguous") return null;
    const queryKeys = new Set(getNameMatchKeys(query));
    if (queryKeys.size === 0) return null;
    const querySignature = getNameWordSignature(query);
    const queryTokens = getNameTokens(query);
    const queryIdentity = getIdentityTokenInfo(query);
    const variantsFor = (character) => [character.name, ...(Array.isArray(character.nameAliases) ? character.nameAliases : [])];
    const unique = (matches) => {
        const values = [...new Map(matches.map((character) => [character.id, character])).values()];
        return values.length === 1 ? values[0] : null;
    };

    if (allowExact) {
        const exact = all.filter((character) => variantsFor(character).some((variant) =>
            getNameMatchKeys(variant).some((key) => queryKeys.has(key)),
        ));
        if (exact.length > 0) return unique(exact);
    }

    const reordered = all.filter((character) => variantsFor(character).some((variant) =>
        querySignature && getNameWordSignature(variant) === querySignature,
    ));
    if (reordered.length > 0) return unique(reordered);

    if (queryTokens.length > 1) {
        const expandedShort = all.filter((character) => variantsFor(character).some((variant) => {
            const variantTokens = getNameTokens(variant);
            return variantTokens.length === 1 && queryTokens.includes(variantTokens[0]);
        }));
        if (expandedShort.length > 0) return unique(expandedShort);
    }

    if (queryIdentity.hadDecorator && queryIdentity.coreTokens.length) {
        const coreSignature = tokenSignature(queryIdentity.coreTokens);
        const decoratedMatches = all.filter((character) => variantsFor(character).some((variant) => {
            const variantCore = getIdentityTokenInfo(variant).coreTokens;
            if (queryIdentity.coreTokens.length === 1) return variantCore.includes(queryIdentity.coreTokens[0]);
            return variantCore.length === queryIdentity.coreTokens.length && tokenSignature(variantCore) === coreSignature;
        }));
        if (decoratedMatches.length > 0) return unique(decoratedMatches);
    }

    // Shortened names match complete tokens only. This keeps Morgan → Alex
    // Morgan while preventing Al → Alice. Ambiguous shared tokens fail closed.
    if (queryTokens.length === 1) {
        const token = queryTokens[0];
        const tokenMatches = all.filter((character) => variantsFor(character).some((variant) =>
            getNameTokens(variant).includes(token),
        ));
        if (tokenMatches.length > 0) return unique(tokenMatches);
    }

    return null;
}

/**
 * Get all unique name strings for a character profile (main name + aliases).
 * Used for categorization and comparison.
 * @param {object} profile
 * @returns {string[]} Array of name strings (lowercased, trimmed)
 */
export function getCharacterNameVariants(profile) {
    const names = [profile.name.toLowerCase().trim()];
    if (profile.nameAliases && Array.isArray(profile.nameAliases)) {
        for (const alias of profile.nameAliases) {
            const a = alias.toLowerCase().trim();
            if (a && !names.includes(a)) names.push(a);
        }
    }
    return names;
}

/**
 * Find a character by word-set similarity (same words, different order).
 * Detects collisions like "Alex Morgan" ↔ "Morgan Alex".
 * @param {string} name
 * @returns {object|null}
 */
export function findCharacterBySimilarName(name) {
    const all = getAllCharacters();
    const normalizedWords = name.toLowerCase().trim().split(/\s+/).filter(Boolean).sort().join(" ");
    if (!normalizedWords) return null;

    for (const c of all) {
        const cWords = c.name.toLowerCase().trim().split(/\s+/).filter(Boolean).sort().join(" ");
        if (cWords === normalizedWords && c.name.toLowerCase().trim() !== name.toLowerCase().trim()) {
            return c;
        }
    }
    return null;
}

/**
 * Search for characters whose names fuzzy-match the query.
 * @param {string} query
 * @returns {Array<object>}
 */
export function searchCharacters(query) {
    const all = getAllCharacters();
    const lowerQuery = query.toLowerCase().trim();
    return all.filter((c) => c.name.toLowerCase().includes(lowerQuery));
}

// ─── Update Operations ────────────────────────────────────

/**
 * Update a character's stats directly.
 * @param {string} charId
 * @param {object} newStats - Full stats object (all 12 stats)
 */
export function updateCharacterStats(charId, newStats) {
    const profile = getStoredCharacter(charId);
    if (!profile) return;
    profile.stats = clampAllStats(newStats);
    saveCharacter(charId, profile);
}

/**
 * Apply a stat delta (additive change) to a character.
 * Values are clamped to [-100, 100] and delta is clamped to statChangeRange.
 * @param {string} charId
 * @param {object} delta - { platonic: { trust: 5 }, romantic: { affection: -3 } }
 * @param {object} [rangeOverride] - { min, max } override for statChangeRange
 * @returns {object} The updated profile
 */
export function applyStatDelta(charId, delta, rangeOverride = null) {
    const profile = getStoredCharacter(charId);
    if (!profile) return null;

    const settings = getSettings();
    const range = rangeOverride || settings.statChangeRange || { min: -5, max: 5 };

    for (const cat of STAT_CATEGORIES) {
        if (!delta[cat]) continue;
        for (const stat of STAT_NAMES) {
            if (delta[cat][stat] === undefined) continue;
            // Clamp the delta to the allowed range
            let change = delta[cat][stat];
            change = Math.max(range.min, Math.min(range.max, change));
            // Apply and clamp final value to [-100, 100]
            profile.stats[cat][stat] = Math.max(-100, Math.min(100, profile.stats[cat][stat] + change));
        }
    }

    saveCharacter(charId, profile);
    return profile;
}

/**
 * Update a character's profile fields (non-stats).
 * @param {string} charId
 * @param {object} updates - Fields to update
 */
export function updateCharacterProfile(charId, updates) {
    const profile = getStoredCharacter(charId);
    if (!profile) return;

    const allowedFields = ["name", "nameAliases", "description", "notes", "source", "dynamicTitle", "narrativeSummary", "relationshipMilestones", "relationshipConditions", "folderId", "avatar", "hardLocks", "softLocks", "suppressDescriptionInjection", "suppressNotesInjection", "statCategoryVisibility"];
    for (const field of allowedFields) {
        if (updates[field] !== undefined) {
            profile[field] = updates[field];
        }
    }

    saveCharacter(charId, profile);
}

/**
 * Add an update log entry to a character.
 * Keeps only the last MAX_UPDATE_LOG entries.
 * @param {string} charId
 * @param {object} logEntry - UpdateLogEntry from the architecture plan
 */
export function addUpdateLogEntry(charId, logEntry) {
    const profile = getStoredCharacter(charId);
    if (!profile) return;

    if (!Array.isArray(profile.updateLog)) profile.updateLog = [];
    profile.updateLog.unshift(logEntry);
    if (profile.updateLog.length > MAX_UPDATE_LOG) {
        profile.updateLog = profile.updateLog.slice(0, MAX_UPDATE_LOG);
    }

    saveCharacter(charId, profile);
}

/**
 * Remove a specific update log entry by sceneId.
 * @param {string} charId
 * @param {string} sceneId
 */
export function removeUpdateLogEntry(charId, sceneId) {
    const profile = getStoredCharacter(charId);
    if (!profile) return;

    if (!Array.isArray(profile.updateLog)) profile.updateLog = [];
    profile.updateLog = profile.updateLog.filter((entry) => entry.sceneId !== sceneId);
    saveCharacter(charId, profile);
}

/**
 * Remove an update log entry by timestamp (for entries without sceneId, e.g. manual edits).
 * @param {string} charId
 * @param {number} timestamp
 */
export function removeUpdateLogEntryByTimestamp(charId, timestamp) {
    const profile = getStoredCharacter(charId);
    if (!profile || !timestamp) return;

    if (!Array.isArray(profile.updateLog)) profile.updateLog = [];
    profile.updateLog = profile.updateLog.filter((entry) => entry.timestamp !== timestamp);
    saveCharacter(charId, profile);
}

// ─── Delete ───────────────────────────────────────────────

/**
 * Delete a character profile entirely.
 * @param {string} charId
 */
export function deleteCharacter(charId) {
    deleteCharacterData(charId);
}

// ─── Folder Operations ────────────────────────────────────

/**
 * Generate a unique folder ID.
 * @returns {string}
 */
function generateFolderId() {
    return "folder_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
}

/**
 * Create a new folder.
 * @param {string} name - Folder display name
 * @returns {object} The new folder
 */
export function createFolder(name) {
    const folders = getFolders();
    const folder = {
        id: generateFolderId(),
        name: name.trim(),
        timestamp: Date.now(),
    };
    folders.push(folder);
    saveFolders(folders);
    return folder;
}

/**
 * Rename a folder.
 * @param {string} folderId
 * @param {string} newName
 */
export function renameFolder(folderId, newName) {
    const folders = getFolders();
    const folder = folders.find((f) => f.id === folderId);
    if (folder) {
        folder.name = newName.trim();
        folder.timestamp = Date.now();
        saveFolders(folders);
    }
}

/**
 * Delete a folder. Characters inside are ejected to unfiled (folderId = null).
 * This NEVER deletes character data — only clears the folderId field.
 * @param {string} folderId
 * @returns {number} Number of characters ejected
 */
export function deleteFolderAndEject(folderId) {
    // Remove the folder from the list
    const folders = getFolders();
    const idx = folders.findIndex((f) => f.id === folderId);
    if (idx === -1) return 0;
    folders.splice(idx, 1);
    saveFolders(folders);

    // Eject all characters in this folder to unfiled
    let ejected = 0;
    const all = getAllCharacters();
    for (const char of all) {
        if (char.folderId === folderId) {
            updateCharacterProfile(char.id, { folderId: null });
            ejected++;
        }
    }

    return ejected;
}

/**
 * Move a character to a folder (or unfiled if folderId is null).
 * @param {string} charId
 * @param {string|null} folderId - Folder ID, or null to unfile
 */
export function moveCharToFolder(charId, folderId) {
    updateCharacterProfile(charId, { folderId });
}

/**
 * Get characters in a specific folder.
 * @param {string} folderId
 * @returns {Array<object>}
 */
export function getCharactersInFolder(folderId) {
    const all = getAllCharacters();
    return all.filter((c) => c.folderId === folderId);
}

/**
 * Get all unfiled characters (no folder assigned).
 * @returns {Array<object>}
 */
export function getUnfiledCharacters() {
    const all = getAllCharacters();
    return all.filter((c) => !c.folderId);
}

/**
 * Get the most recent timestamp from a character's update log.
 * Used for "Recently updated" sort.
 * @param {object} profile
 * @returns {number} Timestamp or 0 if no updates
 */
export function getMostRecentTimestamp(profile) {
    if (!profile.updateLog || profile.updateLog.length === 0) return 0;
    let max = 0;
    for (const entry of profile.updateLog) {
        if (entry.timestamp && entry.timestamp > max) {
            max = entry.timestamp;
        }
    }
    return max;
}

// ─── Import/Export ────────────────────────────────────────

/**
 * Export all character data as a JSON string.
 * @returns {string}
 */
export function exportCharacters() {
    const chars = getCharacters();
    return JSON.stringify(chars, null, 2);
}

/**
 * Validate a single character profile against the expected schema.
 * Returns an array of error messages (empty = valid).
 * @param {object} profile
 * @returns {string[]}
 */
export function validateProfile(profile) {
    const errors = [];

    // Required: id must be a non-empty string
    if (typeof profile.id !== "string" || !profile.id.trim()) {
        errors.push("Missing or invalid 'id' (must be a non-empty string)");
    }

    // Required: name must be a non-empty string
    if (typeof profile.name !== "string" || !profile.name.trim()) {
        errors.push("Missing or invalid 'name' (must be a non-empty string)");
    }

    // Required: stats must be an object with all categories and numeric stat values
    if (!profile.stats || typeof profile.stats !== "object") {
        errors.push("Missing or invalid 'stats' (must be an object)");
    } else {
        for (const cat of STAT_CATEGORIES) {
            if (!profile.stats[cat] || typeof profile.stats[cat] !== "object") {
                errors.push(`Missing or invalid stats category: "${cat}"`);
            } else {
                for (const stat of STAT_NAMES) {
                    const val = profile.stats[cat][stat];
                    if (!Number.isFinite(val)) {
                        errors.push(`Invalid stat value for "${cat}/${stat}" (must be a number, got ${typeof val})`);
                    }
                }
            }
        }
    }

    // updateLog should be an array; tolerate a legacy profile that predates it
    // (treat absent as empty rather than rejecting valid old data on import).
    if (profile.updateLog !== undefined && !Array.isArray(profile.updateLog)) {
        errors.push("Invalid 'updateLog' (must be an array if present)");
    }

    // Optional fields: type checks
    if (profile.description !== undefined && typeof profile.description !== "string") {
        errors.push("Invalid type for 'description' (must be a string)");
    }
    if (profile.notes !== undefined && typeof profile.notes !== "string") {
        errors.push("Invalid type for 'notes' (must be a string)");
    }
    if (profile.dynamicTitle !== undefined && typeof profile.dynamicTitle !== "string") {
        errors.push("Invalid type for 'dynamicTitle' (must be a string)");
    }
    if (profile.narrativeSummary !== undefined && typeof profile.narrativeSummary !== "string") {
        errors.push("Invalid type for 'narrativeSummary' (must be a string)");
    }
    if (profile.relationshipMilestones !== undefined && !Array.isArray(profile.relationshipMilestones)) {
        errors.push("Invalid 'relationshipMilestones' (must be an array if present)");
    }
    if (profile.relationshipConditions !== undefined && !Array.isArray(profile.relationshipConditions)) {
        errors.push("Invalid 'relationshipConditions' (must be an array if present)");
    }
    if (profile.source !== undefined && typeof profile.source !== "string") {
        errors.push("Invalid type for 'source' (must be a string)");
    }
    // folderId and avatar are optional and passed through without validation

    return errors;
}

/**
 * Import character data from a JSON string.
 * Validates each profile against the expected schema before importing.
 * Skips invalid entries and reports errors.
 * @param {string} jsonString
 * @returns {{ count: number, errors: string[] }} Number imported + validation errors
 */
export function importCharacters(jsonString) {
    try {
        const imported = JSON.parse(jsonString);
        if (typeof imported !== "object" || imported === null) {
            return { count: -1, errors: ["Invalid character data: expected a JSON object"] };
        }

        const existing = getCharacters();
        let count = 0;
        const errors = [];

        for (const [id, profile] of Object.entries(imported)) {
            if (!profile || typeof profile !== "object") {
                errors.push(`Entry "${id}": not a valid object, skipped`);
                continue;
            }

            // Validate schema
            const validationErrors = validateProfile(profile);
            if (validationErrors.length > 0) {
                errors.push(`Entry "${profile.name || id}": ${validationErrors.join("; ")}`);
                continue;
            }

            // Check for name collisions
            const similar = findCharacterBySimilarName(profile.name);
            if (similar && similar.id !== id) {
                errors.push(`Entry "${profile.name}": name collision with existing character "${similar.name}" (id=${similar.id}) — skipped to avoid duplicate`);
                continue;
            }

            if (["__proto__", "constructor", "prototype"].includes(id)) { errors.push(`Invalid character id: ${id}`); continue; }
            existing[id] = { ...profile, id, stats: clampAllStats(profile.stats) };
            count++;
        }

        if (count > 0) {
            saveAllCharacters(existing);
        }

        return { count, errors };
    } catch (err) {
        console.error("[RST] Failed to import characters:", err);
        return { count: -1, errors: [err.message || "JSON parse failed"] };
    }
}

// ─── Helpers ──────────────────────────────────────────────

/**
 * Clamp all stat values to [-100, 100].
 * @param {object} stats
 * @returns {object} Clamped stats
 */
function clampAllStats(stats) {
    if (stats === null || stats === undefined) {
        console.error("[RST-DEBUG] clampAllStats called with null/undefined stats! Stack:", new Error().stack);
        // Return blank stats as safety net
        return createBlankStats();
    }
    const clamped = {};
    for (const cat of STAT_CATEGORIES) {
        clamped[cat] = {};
        for (const stat of STAT_NAMES) {
            const val = stats[cat]?.[stat] ?? 0;
            clamped[cat][stat] = Number.isFinite(Number(val)) ? Math.max(-100, Math.min(100, Number(val))) : 0;
        }
    }
    return clamped;
}

/**
 * Get the initials from a character name (for avatar display).
 * @param {string} name
 * @returns {string} 1-2 character initials
 */
export function getInitials(name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
        return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
}

/**
 * Deep clone a stats object.
 * @param {object} stats
 * @returns {object}
 */
export function cloneStats(stats) {
    const clone = {};
    for (const cat of STAT_CATEGORIES) {
        clone[cat] = { ...stats[cat] };
    }
    return clone;
}
