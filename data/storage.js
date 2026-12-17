/**
 * storage.js — ST storage API wrapper
 * Handles extension_settings.rst and chat_metadata.rst
 */

import { chat_metadata, saveSettings, saveSettingsDebounced, saveChatDebounced } from "../../../../../script.js";
import { extension_settings } from "../../../../../scripts/extensions.js";
import { getContext } from "../../../../extensions.js";
import { getSanitizedFilename } from "../../../../../scripts/utils.js";
import { normalizeNameForMatch, getNameMatchKeys } from "../lib/nameIdentity.js";

export { normalizeNameForMatch, getNameMatchKeys } from "../lib/nameIdentity.js";

const NAMESPACE = "rst";

const RECOVERY_STORAGE_PREFIX = "rst:durability-recovery:";
const RECOVERY_VERSION = 3;

function getRecoveryStorage() {
    for (const candidate of [globalThis.localStorage, globalThis.sessionStorage]) {
        try {
            if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function") return candidate;
        } catch (_) { /* storage can be blocked by browser policy */ }
    }
    return null;
}

function fingerprintRst(value) {
    let text;
    try { text = JSON.stringify(value ?? null); }
    catch (_) { return "unserializable"; }
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function chatOwnershipKey(context) {
    if (!context) return null;
    return JSON.stringify([context.chatId, context.characterId, context.groupId]);
}

function recoveryOwnerKey(context) {
    if (!context) return "unknown";
    if (context.groupId !== null && context.groupId !== undefined && context.groupId !== "") {
        return `group:${String(context.groupId)}`;
    }
    const character = Array.isArray(context.characters) ? context.characters[context.characterId] : null;
    const stableCharacter = character?.avatar || character?.name || context.characterId;
    return `character:${String(stableCharacter ?? "unknown")}`;
}

function recoveryIntegrity(metadata = null, context = null) {
    const source = metadata || context?.chatMetadata || chat_metadata;
    return String(source?.integrity || "").trim();
}

/**
 * v3 recovery ownership deliberately includes BOTH the host filename and the
 * integrity slug. A normal JSONL import can preserve chat_metadata.integrity,
 * so integrity alone cannot distinguish the imported copy from its source.
 *
 * Host rename is the only operation allowed to move this identity to another
 * filename, via migrateRecoveryRecordForRename(). This preserves recovery
 * through a verified rename without making imports/copies eligible.
 */
function recoveryIdentityKey(context, metadata = null) {
    if (!context) return null;
    return JSON.stringify([
        "chat",
        recoveryOwnerKey(context),
        String(context.chatId ?? ""),
        recoveryIntegrity(metadata, context),
    ]);
}

// v0.1.44 keyed recovery only by [integrity, owner]. Keep this helper solely
// for safe migration when the CURRENT filename still matches the filename
// recorded by the old journal. An imported copy with the same integrity slug
// therefore cannot steal the source chat's v2 recovery.
function v2RecoveryIdentityKey(context, metadata = null) {
    if (!context) return null;
    const integrity = recoveryIntegrity(metadata, context);
    if (!integrity) return null;
    return JSON.stringify(["integrity", integrity, recoveryOwnerKey(context)]);
}

function recoveryStorageKey(identityKey) {
    return identityKey ? `${RECOVERY_STORAGE_PREFIX}${identityKey}` : null;
}

function legacyRecoveryStorageKey(chatKey) {
    return chatKey ? `${RECOVERY_STORAGE_PREFIX}${chatKey}` : null;
}

function makeV3RecoveryRecord(context, metadata, sourceRecord) {
    const identityKey = recoveryIdentityKey(context, metadata);
    return {
        version: RECOVERY_VERSION,
        identityKey,
        chatKey: chatOwnershipKey(context),
        chatFile: String(context?.chatId ?? ""),
        ownerKey: recoveryOwnerKey(context),
        integrity: recoveryIntegrity(metadata, context),
        createdAt: sourceRecord?.createdAt || Date.now(),
        staleFingerprint: sourceRecord?.staleFingerprint,
        authoritativeFingerprint: sourceRecord?.authoritativeFingerprint,
        authoritative: structuredClone(sourceRecord?.authoritative || {}),
    };
}

function readRecoveryRecord(context, metadata = null) {
    const storage = getRecoveryStorage();
    const identityKey = recoveryIdentityKey(context, metadata);
    const key = recoveryStorageKey(identityKey);
    if (!storage || !key) return null;
    try {
        const parsed = JSON.parse(storage.getItem(key) || "null");
        if (parsed?.version === RECOVERY_VERSION && parsed?.identityKey === identityKey) return parsed;

        // v0.1.44 v2 migration is intentionally filename-gated. The v2 key is
        // shared by imports that preserve integrity, but the record also stores
        // the original filename-scoped chat key. Only that original filename may
        // claim/migrate the record. A copied/imported filename gets no recovery.
        const currentChatKey = chatOwnershipKey(context);
        const oldV2Identity = v2RecoveryIdentityKey(context, metadata);
        const oldV2Key = recoveryStorageKey(oldV2Identity);
        const oldV2 = oldV2Key ? JSON.parse(storage.getItem(oldV2Key) || "null") : null;
        if (
            oldV2?.version === 2
            && oldV2?.identityKey === oldV2Identity
            && oldV2?.legacyChatKey === currentChatKey
        ) {
            const migrated = makeV3RecoveryRecord(context, metadata, oldV2);
            storage.setItem(key, JSON.stringify(migrated));
            storage.removeItem(oldV2Key);
            return migrated;
        }

        // v0.1.43 v1 migration remains filename-scoped for the same reason.
        const legacyKey = legacyRecoveryStorageKey(currentChatKey);
        const legacy = legacyKey ? JSON.parse(storage.getItem(legacyKey) || "null") : null;
        if (legacy?.version === 1 && legacy?.chatKey === currentChatKey) {
            const migrated = makeV3RecoveryRecord(context, metadata, legacy);
            storage.setItem(key, JSON.stringify(migrated));
            storage.removeItem(legacyKey);
            return migrated;
        }
        return null;
    } catch (err) {
        console.warn("[RST] Could not read durability recovery record.", err);
        return null;
    }
}

function writeRecoveryRecord(context, metadata, staleSnapshot, authoritativeSnapshot) {
    const storage = getRecoveryStorage();
    const identityKey = recoveryIdentityKey(context, metadata);
    const key = recoveryStorageKey(identityKey);
    if (!storage || !key) return false;
    const record = makeV3RecoveryRecord(context, metadata, {
        createdAt: Date.now(),
        staleFingerprint: fingerprintRst(staleSnapshot),
        authoritativeFingerprint: fingerprintRst(authoritativeSnapshot),
        authoritative: structuredClone(authoritativeSnapshot),
    });
    try {
        storage.setItem(key, JSON.stringify(record));
        return true;
    } catch (err) {
        console.error("[RST] Could not retain durability recovery state outside the chat file.", err);
        return false;
    }
}

function clearRecoveryRecord(context, metadata = null) {
    const storage = getRecoveryStorage();
    if (!storage || !context) return;
    const keys = [
        recoveryStorageKey(recoveryIdentityKey(context, metadata)),
        legacyRecoveryStorageKey(chatOwnershipKey(context)),
    ].filter(Boolean);
    try {
        for (const key of new Set(keys)) storage.removeItem(key);
    } catch (_) { /* best effort */ }
}

function parseStoredRecord(raw) {
    try { return JSON.parse(raw || "null"); }
    catch (_) { return null; }
}

function ownerKeyFromRenameEvent(eventData = {}) {
    if (eventData.groupId !== null && eventData.groupId !== undefined && eventData.groupId !== "") {
        return `group:${String(eventData.groupId)}`;
    }
    if (eventData.avatarId !== null && eventData.avatarId !== undefined && eventData.avatarId !== "") {
        return `character:${String(eventData.avatarId)}`;
    }
    return null;
}

function recordOwnerKey(record) {
    if (typeof record?.ownerKey === "string" && record.ownerKey) return record.ownerKey;
    try {
        const identity = JSON.parse(record?.identityKey || "null");
        if (Array.isArray(identity) && identity[0] === "integrity") return String(identity[2] || "");
        if (Array.isArray(identity) && identity[0] === "chat") return String(identity[1] || "");
    } catch (_) { /* malformed old record */ }
    return null;
}

function recordChatFile(record) {
    if (typeof record?.chatFile === "string") return record.chatFile;
    try {
        const chatKey = JSON.parse(record?.chatKey || record?.legacyChatKey || "null");
        if (Array.isArray(chatKey)) return String(chatKey[0] ?? "");
    } catch (_) { /* malformed old record */ }
    return null;
}

function recordIntegrity(record) {
    if (typeof record?.integrity === "string") return record.integrity;
    try {
        const identity = JSON.parse(record?.identityKey || "null");
        if (Array.isArray(identity) && identity[0] === "integrity") return String(identity[1] || "");
        if (Array.isArray(identity) && identity[0] === "chat") return String(identity[3] || "");
    } catch (_) { /* malformed old record */ }
    return "";
}

/**
 * Move a recovery journal ONLY in response to SillyTavern's verified
 * CHAT_RENAMED event. Imports/copies do not emit this event and therefore never
 * acquire the source chat's recovery ownership, even when they preserve the
 * source integrity slug and RST payload byte-for-byte.
 *
 * @param {{avatarId?:string, groupId?:string|number|null, oldFileName?:string, newFileName?:string}} eventData
 * @returns {boolean} true when at least one matching recovery record moved
 */
function normalizeHostRenameFileName(value) {
    // Host chat IDs are filename basenames. Spaces are significant and must be
    // preserved exactly; only remove SillyTavern's terminal JSONL suffix.
    return String(value ?? "").replace(/\.jsonl$/i, "");
}

async function resolveCanonicalHostRenameFileName(value) {
    const requested = String(value ?? "");
    if (!requested) return "";
    try {
        // Stock CHAT_RENAMED exposes the request-body spelling, even when the
        // server accepted a sanitized filename instead. Ask the same host
        // sanitizer used by SillyTavern to resolve the canonical destination
        // rather than guessing or searching by integrity across chat names.
        const canonical = await getSanitizedFilename(requested);
        return normalizeHostRenameFileName(canonical);
    } catch (err) {
        console.warn("[RST] Could not verify canonical renamed chat filename; durability recovery remains on the source name.", err);
        return "";
    }
}

export async function migrateRecoveryRecordForRename(eventData = {}) {
    const storage = getRecoveryStorage();
    // SillyTavern's CHAT_RENAMED payload carries request-body filenames with
    // a `.jsonl` suffix, while getContext().chatId / RST recovery ownership
    // uses the extensionless chat id. The destination spelling can also differ
    // from the event when the server sanitizes the requested filename, so use
    // the host sanitizer to obtain the exact canonical basename before moving
    // recovery ownership. Imports/copies remain ineligible for migration.
    const oldFileName = normalizeHostRenameFileName(eventData?.oldFileName);
    const newFileName = await resolveCanonicalHostRenameFileName(eventData?.newFileName);
    const ownerKey = ownerKeyFromRenameEvent(eventData);
    if (!storage || !oldFileName || !newFileName || oldFileName === newFileName || !ownerKey) return false;

    const candidates = [];
    try {
        const length = Number(storage.length || 0);
        for (let i = 0; i < length; i++) {
            const key = storage.key?.(i);
            if (typeof key === "string" && key.startsWith(RECOVERY_STORAGE_PREFIX)) candidates.push(key);
        }
    } catch (err) {
        console.warn("[RST] Could not enumerate durability recovery records for chat rename.", err);
        return false;
    }

    let moved = false;
    for (const oldKey of candidates) {
        const record = parseStoredRecord(storage.getItem(oldKey));
        if (!record || ![2, RECOVERY_VERSION].includes(record.version)) continue;
        if (recordOwnerKey(record) !== ownerKey) continue;
        if (recordChatFile(record) !== oldFileName) continue;

        const integrity = recordIntegrity(record);
        const identityKey = JSON.stringify(["chat", ownerKey, newFileName, integrity]);
        const newKey = recoveryStorageKey(identityKey);
        if (!newKey) continue;

        const migrated = {
            version: RECOVERY_VERSION,
            identityKey,
            chatKey: null,
            chatFile: newFileName,
            ownerKey,
            integrity,
            createdAt: record.createdAt || Date.now(),
            staleFingerprint: record.staleFingerprint,
            authoritativeFingerprint: record.authoritativeFingerprint,
            authoritative: structuredClone(record.authoritative || {}),
        };

        try {
            storage.setItem(newKey, JSON.stringify(migrated));
            if (newKey !== oldKey) storage.removeItem(oldKey);
            moved = true;
        } catch (err) {
            console.error("[RST] Could not migrate durability recovery state across chat rename.", err);
        }
    }
    return moved;
}

function replaceObjectContents(target, source) {
    for (const key of Object.keys(target || {})) delete target[key];
    for (const [key, value] of Object.entries(source || {})) target[key] = structuredClone(value);
    return target;
}

function stripEvidenceFields(obj, keys) {
    if (!obj || typeof obj !== "object") return false;
    let changed = false;
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            delete obj[key];
            changed = true;
        }
    }
    return changed;
}

function scrubLegacyRelationshipEvidence(data) {
    if (!data || typeof data !== "object") return false;
    let changed = false;
    const characters = data.characters && typeof data.characters === "object" ? data.characters : {};
    for (const profile of Object.values(characters)) {
        if (!profile || typeof profile !== "object") continue;
        for (const milestone of (Array.isArray(profile.relationshipMilestones) ? profile.relationshipMilestones : [])) {
            changed = stripEvidenceFields(milestone, ["evidenceRefs", "messageRange", "evidencePreview", "candidateIds"]) || changed;
        }
        for (const condition of (Array.isArray(profile.relationshipConditions) ? profile.relationshipConditions : [])) {
            changed = stripEvidenceFields(condition, ["evidenceRefs"]) || changed;
        }
        for (const entry of (Array.isArray(profile.updateLog) ? profile.updateLog : [])) {
            changed = stripEvidenceFields(entry, ["evidenceRefs", "inertiaAdjustments"]) || changed;
        }
    }

    const pending = data.pendingUpdates;
    for (const update of (Array.isArray(pending?.characterUpdates) ? pending.characterUpdates : [])) {
        changed = stripEvidenceFields(update, ["evidenceRefs", "inertiaAdjustments"]) || changed;
        for (const item of (Array.isArray(update.proposedMilestones) ? update.proposedMilestones : [])) {
            changed = stripEvidenceFields(item, ["evidence"]) || changed;
        }
        for (const item of (Array.isArray(update.proposedConditions) ? update.proposedConditions : [])) {
            changed = stripEvidenceFields(item, ["evidence"]) || changed;
        }
        for (const item of (Array.isArray(update.resolvedConditions) ? update.resolvedConditions : [])) {
            changed = stripEvidenceFields(item, ["evidence"]) || changed;
        }
    }

    for (const result of (Array.isArray(data.pendingMilestoneScan) ? data.pendingMilestoneScan : [])) {
        for (const milestone of (Array.isArray(result?.milestones) ? result.milestones : [])) {
            changed = stripEvidenceFields(milestone, ["evidenceRefs", "messageRange", "evidencePreview", "candidateIds"]) || changed;
        }
    }
    return changed;
}

function scrubPendingLockEvidence(results) {
    if (!Array.isArray(results)) return false;
    let changed = false;
    for (const result of results) {
        for (const lock of [
            ...(Array.isArray(result?.hardLocks) ? result.hardLocks : []),
            ...(Array.isArray(result?.softLocks) ? result.softLocks : []),
        ]) {
            changed = stripEvidenceFields(lock, ["evidenceRefs", "evidence"]) || changed;
        }
    }
    return changed;
}


// ─── Name blacklist helpers ───────────────────────────────

/**
 * Normalize names for blacklist matching without destroying the display text.
 * Handles case, Unicode width, dash variants, stray punctuation, and whitespace.
 * @param {string} name
 * @returns {string}
 */
/**
 * Parse comma/newline separated blacklist text.
 * @param {string|string[]} value
 * @returns {string[]}
 */
export function parseNameBlacklist(value) {
    if (Array.isArray(value)) {
        return value.map((s) => String(s || "").trim()).filter(Boolean);
    }
    return String(value || "")
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
}

function nameKeysSet(names) {
    const keys = new Set();
    for (const name of names || []) {
        for (const key of getNameMatchKeys(name)) keys.add(key);
    }
    return keys;
}

/**
 * Check whether a name is excluded by the per-chat blacklist or optional extras.
 * @param {string} name
 * @param {string[]} [extraNames]
 * @returns {boolean}
 */
export function isNameBlacklisted(name, extraNames = []) {
    const candidateKeys = getNameMatchKeys(name);
    if (candidateKeys.length === 0) return true;
    const blacklistKeys = nameKeysSet([...(getNameBlacklist() || []), ...(extraNames || [])]);
    return candidateKeys.some((key) => blacklistKeys.has(key));
}

/**
 * RST metadata mutations that need a real durability receipt are serialized in
 * a narrow RST-only FIFO. They still enter persistence through SillyTavern's
 * stock saveMetadata() -> saveChatConditional() path, so they participate in
 * the host's own whole-chat save ordering instead of racing it with a second
 * direct /api/chats/save writer.
 */
let ownedRstMutationTail = Promise.resolve();
const OWNED_SAVE_STACK_MARKER = "rstOwnedSaveInvocation";

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function isOwnedSaveStack() {
    try {
        return String(new Error().stack || "").includes(OWNED_SAVE_STACK_MARKER);
    } catch (_) {
        return false;
    }
}

async function rstOwnedSaveInvocation(context) {
    return await context.saveMetadata();
}

function getSavePath(input) {
    try {
        const raw = typeof input === "string" ? input : input?.url;
        if (!raw) return "";
        return new URL(raw, globalThis.location?.href || "http://localhost/").pathname;
    } catch (_) {
        const raw = typeof input === "string" ? input : input?.url;
        return String(raw || "").split("?")[0];
    }
}

function restoreMetadataProperty(metadata, descriptor, value) {
    try {
        if (descriptor && Object.prototype.hasOwnProperty.call(descriptor, "value")) {
            Object.defineProperty(metadata, NAMESPACE, { ...descriptor, value });
            return;
        }
        if (descriptor && (descriptor.get || descriptor.set)) {
            // RST owns a normal data property in stock SillyTavern. If another
            // extension replaced it with an accessor while this transaction was
            // active, fail conservatively by restoring that descriptor rather
            // than trying to compose two virtual stores.
            Object.defineProperty(metadata, NAMESPACE, descriptor);
            if (descriptor.set) descriptor.set.call(metadata, value);
            return;
        }
        Object.defineProperty(metadata, NAMESPACE, {
            configurable: true,
            enumerable: true,
            writable: true,
            value,
        });
    } catch (err) {
        console.warn("[RST] Failed to restore metadata property after owned save.", err);
        try { metadata[NAMESPACE] = value; } catch (_) { /* best effort */ }
    }
}

async function persistAuthoritativeCorrectionWithReceipt({ context, originMetadata, expectedPath, isSubmissionCurrent }) {
    if (!context || !originMetadata || typeof context.saveMetadata !== "function" || typeof globalThis.fetch !== "function") {
        return { ok: false, stable: false, savedSnapshot: null };
    }

    const originalDescriptor = Object.getOwnPropertyDescriptor(originMetadata, NAMESPACE);
    if (originalDescriptor && originalDescriptor.configurable === false) {
        return { ok: false, stable: false, savedSnapshot: null };
    }

    let liveValue = isPlainObject(originMetadata[NAMESPACE]) ? originMetadata[NAMESPACE] : {};
    let savedSnapshot = null;
    let ownedSerialized = false;
    let receiptSeen = false;
    let receiptOk = false;
    const originalFetch = globalThis.fetch;

    Object.defineProperty(originMetadata, NAMESPACE, {
        configurable: true,
        enumerable: true,
        get() {
            if (!isOwnedSaveStack() || !isSubmissionCurrent()) return liveValue;
            // Capture the freshest authoritative state at the exact moment the
            // stock host serializes this corrective save.
            savedSnapshot = structuredClone(liveValue);
            ownedSerialized = true;
            return savedSnapshot;
        },
        set(value) {
            liveValue = isPlainObject(value) ? value : {};
        },
    });

    const fetchObserver = async function rstCorrectionFetchObserver(input, init) {
        const path = getSavePath(input);
        const ownedRequest = ownedSerialized && path === expectedPath && isOwnedSaveStack();
        const response = await originalFetch.call(this, input, init);
        if (ownedRequest && !receiptSeen) {
            receiptSeen = true;
            receiptOk = !!response?.ok;
        }
        return response;
    };
    globalThis.fetch = fetchObserver;

    try {
        if (!isSubmissionCurrent()) return { ok: false, stable: false, savedSnapshot: null };
        await rstOwnedSaveInvocation(context);
    } finally {
        if (globalThis.fetch === fetchObserver) globalThis.fetch = originalFetch;
        restoreMetadataProperty(originMetadata, originalDescriptor, liveValue);
    }

    const ok = ownedSerialized && receiptSeen && receiptOk && !!savedSnapshot;
    const stable = ok && fingerprintRst(liveValue) === fingerprintRst(savedSnapshot);
    return { ok, stable, savedSnapshot };
}

/**
 * Persist one private RST metadata mutation through SillyTavern's stock save
 * mutex without publishing the tentative draft to ordinary readers/saves.
 *
 * The RST property is virtualized only for the async call chain created by this
 * invocation. Older/queued stock saves keep seeing the authoritative live RST
 * object. Once the owned save serializes, the draft is fixed for that request.
 * A successful exact owned response publishes through the supplied merge
 * callback *before* the host save mutex is released, so later stock saves carry
 * the confirmed state. Failure publishes nothing; there is no whole-namespace
 * rollback that could erase somebody else's later change.
 *
 * @param {(draft: object, base: object) => any} mutate synchronous draft mutator
 * @param {{publish?: (ctx:{live:object,draft:object,base:object,result:any})=>void}} [options]
 * @returns {Promise<boolean>} true only when the exact owned stock request returned 2xx
 */
export function persistRstMutation(mutate, options = {}) {
    // Capture ownership at SUBMISSION time, before this job waits behind any
    // older RST mutation. A queued approval must never adopt whichever chat
    // happens to be active when its FIFO turn finally arrives.
    const submissionContext = getContext?.();
    const submissionMetadata = submissionContext?.chatMetadata || chat_metadata;
    const submissionKey = submissionContext
        ? JSON.stringify([submissionContext.chatId, submissionContext.characterId, submissionContext.groupId])
        : null;
    const isSubmissionCurrent = () => {
        const current = getContext?.();
        if (!current || !submissionContext || !submissionMetadata) return false;
        const currentMetadata = current.chatMetadata || chat_metadata;
        const currentKey = JSON.stringify([current.chatId, current.characterId, current.groupId]);
        return currentMetadata === submissionMetadata
            && currentKey === submissionKey;
    };

    const run = async () => {
        const context = submissionContext;
        if (!context || typeof context.saveMetadata !== "function" || typeof globalThis.fetch !== "function") return false;
        if (!isSubmissionCurrent()) {
            console.warn("[RST] Owned metadata mutation cancelled because its initiating chat is no longer active.");
            return false;
        }

        const originMetadata = submissionMetadata;
        if (!originMetadata || typeof originMetadata !== "object") return false;

        const originalDescriptor = Object.getOwnPropertyDescriptor(originMetadata, NAMESPACE);
        if (originalDescriptor && originalDescriptor.configurable === false) {
            console.warn("[RST] Cannot virtualize non-configurable chat metadata; owned save aborted.");
            return false;
        }

        let liveValue = isPlainObject(originMetadata[NAMESPACE]) ? originMetadata[NAMESPACE] : {};
        let base = null;
        let draft = null;
        let mutationResult;
        let preparationError = null;
        let ownedSerialized = false;
        let receiptSeen = false;
        let receiptOk = false;
        let published = false;
        let publicationRejected = false;
        let publicationError = null;
        const expectedPath = context.groupId !== null && context.groupId !== undefined && context.groupId !== ""
            ? "/api/chats/group/save"
            : "/api/chats/save";
        const originalFetch = globalThis.fetch;

        const prepareDraft = () => {
            if (draft || preparationError) return draft;
            try {
                base = structuredClone(isPlainObject(liveValue) ? liveValue : {});
                draft = structuredClone(base);
                mutationResult = typeof mutate === "function" ? mutate(draft, base) : undefined;
                if (mutationResult && typeof mutationResult.then === "function") {
                    throw new Error("RST owned metadata mutators must be synchronous.");
                }
                return draft;
            } catch (err) {
                preparationError = err instanceof Error ? err : new Error(String(err));
                draft = null;
                return null;
            }
        };

        Object.defineProperty(originMetadata, NAMESPACE, {
            configurable: true,
            enumerable: true,
            get() {
                if (!isOwnedSaveStack() || !isSubmissionCurrent()) return liveValue;
                const ownedDraft = prepareDraft();
                if (!ownedDraft) return liveValue;
                ownedSerialized = true;
                return ownedDraft;
            },
            set(value) {
                // Unrelated RST work remains authoritative while the private
                // approval/blacklist draft waits for the host save slot.
                liveValue = isPlainObject(value) ? value : {};
            },
        });

        const fetchObserver = async function rstOwnedFetchObserver(input, init) {
            const path = getSavePath(input);
            const ownedRequest = ownedSerialized && path === expectedPath && isOwnedSaveStack();
            const response = await originalFetch.call(this, input, init);
            if (ownedRequest && !receiptSeen) {
                receiptSeen = true;
                receiptOk = !!response?.ok;
                if (receiptOk && !published && draft && !preparationError) {
                    try {
                        if (typeof options.publish === "function") {
                            const publishResult = options.publish({ live: liveValue, draft, base, result: mutationResult });
                            if (publishResult === false) {
                                publicationRejected = true;
                            } else {
                                published = true;
                            }
                        } else {
                            // Callers that only need an attributable receipt may omit
                            // publish entirely; their live state is intentionally left
                            // untouched.
                            published = true;
                        }
                    } catch (err) {
                        publicationError = err instanceof Error ? err : new Error(String(err));
                        console.error("[RST] Owned save succeeded but live publication failed.", err);
                    }
                }
            }
            return response;
        };
        globalThis.fetch = fetchObserver;

        try {
            if (!isSubmissionCurrent()) {
                console.warn("[RST] Owned metadata mutation cancelled before persistence because its initiating chat changed.");
                return false;
            }
            await rstOwnedSaveInvocation(context);
        } finally {
            if (globalThis.fetch === fetchObserver) globalThis.fetch = originalFetch;
            restoreMetadataProperty(originMetadata, originalDescriptor, liveValue);
        }

        if (preparationError) throw preparationError;

        // A 2xx request can still be semantically rejected at publication time
        // if approval-owned fields changed while the request was in flight. The
        // stale draft may already be durable at that point, so correction needs
        // its OWN attributable stock-save receipt. Keep an external chat-scoped
        // recovery record until an authoritative corrective write is confirmed.
        if ((publicationRejected || publicationError) && receiptOk && isSubmissionCurrent()) {
            let durableStale = structuredClone(draft || {});
            let corrected = false;

            // A later live edit can race even the correction. Retry a small number
            // of times, always snapshotting the current authoritative RST state at
            // host serialization time. The recovery record follows the last state
            // known to be durable, so a failed final attempt can be repaired on reopen.
            for (let attempt = 0; attempt < 3 && isSubmissionCurrent(); attempt++) {
                const authoritativeNow = structuredClone(isPlainObject(liveValue) ? liveValue : {});
                writeRecoveryRecord(context, originMetadata, durableStale, authoritativeNow);

                const correction = await persistAuthoritativeCorrectionWithReceipt({
                    context,
                    originMetadata,
                    expectedPath,
                    isSubmissionCurrent,
                });

                if (!correction.ok) {
                    // The failed request did not replace the last known durable
                    // state. Refresh the journal's authoritative side in case the
                    // live RST object changed again while the correction waited.
                    writeRecoveryRecord(
                        context,
                        originMetadata,
                        durableStale,
                        structuredClone(isPlainObject(liveValue) ? liveValue : {}),
                    );
                    console.warn("[RST] Authoritative conflict correction was not confirmed on disk; recovery state retained for this chat.");
                    break;
                }

                durableStale = structuredClone(correction.savedSnapshot || authoritativeNow);
                if (correction.stable) {
                    corrected = true;
                    clearRecoveryRecord(context, originMetadata);
                    break;
                }
            }

            if (!corrected) {
                console.warn("[RST] Relationship approval remains rejected in live state, but disk recovery is still pending.");
            }
        }
        if (publicationError) throw publicationError;
        if (!ownedSerialized || !receiptSeen || !receiptOk || !published) {
            if (ownedSerialized && receiptSeen && !receiptOk) {
                console.warn(`[RST] Owned native chat persistence failed for ${expectedPath}.`);
            } else if (!receiptSeen) {
                console.warn("[RST] Could not attribute an exact stock save receipt; mutation left unpublished.");
            }
            return false;
        }
        return true;
    };

    const job = ownedRstMutationTail.then(run, run);
    ownedRstMutationTail = job.catch(() => {});
    return job;
}

/**
 * Recover an authoritative RST state after a conflict correction could not be
 * confirmed. The record lives outside the chat file specifically so reopening a
 * chat whose last durable write is the rejected approval cannot silently make
 * that stale approval authoritative again.
 *
 * Recovery is only auto-applied when the loaded RST fingerprint exactly matches
 * the stale version recorded at failure. If the chat changed independently, RST
 * refuses to overwrite it and leaves the recovery record for manual inspection.
 */
export async function recoverPendingRstPersistence() {
    const context = getContext?.();
    const metadata = context?.chatMetadata || chat_metadata;
    if (!context || !metadata) return false;

    const record = readRecoveryRecord(context, metadata);
    if (!record) return false;

    const current = isPlainObject(metadata[NAMESPACE]) ? metadata[NAMESPACE] : {};
    const currentFingerprint = fingerprintRst(current);

    if (currentFingerprint === record.authoritativeFingerprint) {
        clearRecoveryRecord(context, metadata);
        return true;
    }

    if (currentFingerprint !== record.staleFingerprint) {
        console.warn("[RST] Pending durability recovery was not auto-applied because the saved RST state changed independently.");
        return false;
    }

    const restored = replaceObjectContents(current, record.authoritative || {});
    metadata[NAMESPACE] = restored;
    console.warn("[RST] Restored authoritative relationship state from a pending durability recovery record.");
    globalThis.toastr?.warning?.(
        "Recovered an unconfirmed relationship update after a failed save. RST is retrying the chat metadata save.",
        "RST Recovery",
    );

    const persisted = await persistRstMutation(() => {});
    if (persisted) {
        clearRecoveryRecord(context, metadata);
        return true;
    }

    console.warn("[RST] Recovered relationship state is live, but the corrective disk save is still unconfirmed. Recovery record retained.");
    return false;
}

/**
 * Persist the current RST namespace through the owned stock-save path. Kept as
 * a compatibility helper for callers that only need an immediate receipt.
 */
export async function persistChatNow() {
    return await persistRstMutation(() => {});
}

function notifyProfileChange() {
    if (typeof $ === "function" && typeof document !== "undefined") $(document).trigger("rst:profiles-changed");
}

// ─── Extension Settings (Global) ──────────────────────────

/**
 * Get the RST namespace from extension_settings.
 * Initializes it if missing.
 */
function ensureSettingsNamespace() {
    if (!extension_settings[NAMESPACE]) {
        extension_settings[NAMESPACE] = {
            settings: getDefaultSettings(),
        };
    }
    if (!extension_settings[NAMESPACE].settings) {
        extension_settings[NAMESPACE].settings = getDefaultSettings();
    }
    if (scrubPendingLockEvidence(extension_settings[NAMESPACE].pendingLockScan)) {
        saveSettingsDebounced();
    }
}

/**
 * Get all RST extension settings.
 * @returns {object} The settings object
 */
export function getSettings() {
    ensureSettingsNamespace();
    return extension_settings[NAMESPACE].settings;
}

/**
 * Save a single setting value.
 * @param {string} key - Dot-notation path (e.g. "connections.statUpdateLLM")
 * @param {*} value
 */
export function saveSetting(key, value) {
    ensureSettingsNamespace();
    const parts = key.split(".");
    let obj = extension_settings[NAMESPACE].settings;
    for (let i = 0; i < parts.length - 1; i++) {
        if (obj[parts[i]] === undefined) obj[parts[i]] = {};
        obj = obj[parts[i]];
    }
    obj[parts[parts.length - 1]] = value;
    saveSettingsDebounced();
}

/**
 * Replace all settings at once.
 * @param {object} newSettings
 */
export function saveAllSettings(newSettings) {
    ensureSettingsNamespace();
    extension_settings[NAMESPACE].settings = newSettings;
    saveSettingsDebounced();
}

/**
 * Persist extension settings to disk immediately.
 *
 * Ordinary controls still queue SillyTavern's normal debounced save so existing
 * behavior remains lightweight while editing. Explicit RST Save buttons call
 * this function instead: saveSettings() performs the host's awaited settings
 * POST immediately, so the user never has to wait for the debounce window
 * before refreshing SillyTavern.
 *
 * @returns {Promise<boolean>} true once the immediate save call completes
 */
export async function persistSettings() {
    try {
        await saveSettings();
        return true;
    } catch (err) {
        // SillyTavern normally handles/report its own save errors, but keep a
        // defensive boundary in case a host version lets one propagate.
        console.warn("[RST] Immediate extension settings save failed.", err);
        return false;
    }
}

// ─── Character Profiles (Per-Chat) ────────────────────────

/**
 * Get all character profiles for the current chat.
 * @returns {object} Map of character ID → profile
 */
export function getCharacters() {
    ensureChatNamespace();
    if (!chat_metadata[NAMESPACE].characters || typeof chat_metadata[NAMESPACE].characters !== "object" || Array.isArray(chat_metadata[NAMESPACE].characters)) {
        chat_metadata[NAMESPACE].characters = {};
    }
    return chat_metadata[NAMESPACE].characters;
}

/**
 * Get a single character profile by ID for the current chat.
 * @param {string} charId
 * @returns {object|null}
 */
export function getCharacter(charId) {
    ensureChatNamespace();
    return chat_metadata[NAMESPACE].characters?.[charId] || null;
}

/**
 * Save a character profile to the current chat.
 * @param {string} charId
 * @param {object} profile
 */
export function saveCharacter(charId, profile) {
    ensureChatNamespace();
    if (!chat_metadata[NAMESPACE].characters) {
        chat_metadata[NAMESPACE].characters = {};
    }
    chat_metadata[NAMESPACE].characters[charId] = profile;
    saveChatDebounced();
    notifyProfileChange();
}

/**
 * Delete a character profile from the current chat.
 * @param {string} charId
 */
export function deleteCharacterData(charId) {
    ensureChatNamespace();
    if (chat_metadata[NAMESPACE].characters) {
        delete chat_metadata[NAMESPACE].characters[charId];
        const data = chat_metadata[NAMESPACE];
        data.presentCharacters = data.presentCharacters.filter(id => id !== charId);
        delete data.presenceModes[charId];
        for (const scene of data.scenes) if (scene && Array.isArray(scene.charactersPresent)) scene.charactersPresent = scene.charactersPresent.filter(id => id !== charId);
        if (Array.isArray(data.pendingUpdates?.characterUpdates)) {
            data.pendingUpdates.characterUpdates = data.pendingUpdates.characterUpdates.filter(update => update.characterId !== charId);
            if (!data.pendingUpdates.characterUpdates.length) data.pendingUpdates = null;
        }
        saveChatDebounced();
        notifyProfileChange();
    }
}

/**
 * Replace all character data for the current chat.
 * @param {object} characters Map of charId → profile
 */
export function saveAllCharacters(characters) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].characters = (characters && typeof characters === "object" && !Array.isArray(characters)) ? characters : {};
    saveChatDebounced();
}

// ─── Folders (Per-Chat) ───────────────────────────────────

/**
 * Get all folders for the current chat.
 * @returns {Array<{id: string, name: string, timestamp: number}>}
 */
export function getFolders() {
    ensureChatNamespace();
    if (!Array.isArray(chat_metadata[NAMESPACE].folders)) {
        chat_metadata[NAMESPACE].folders = [];
    }
    return chat_metadata[NAMESPACE].folders;
}

/**
 * Save the folders array.
 * @param {Array<{id: string, name: string, timestamp: number}>} folders
 */
export function saveFolders(folders) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].folders = folders;
    saveChatDebounced();
}

// ─── Per-Chat Data ────────────────────────────────────────

/**
 * Ensure the RST namespace exists in chat_metadata.
 */
function ensureChatNamespace() {
    if (!chat_metadata[NAMESPACE] || typeof chat_metadata[NAMESPACE] !== "object" || Array.isArray(chat_metadata[NAMESPACE])) {
        chat_metadata[NAMESPACE] = {};
    }

    // Defensive migration/backfill. Old chats/imports may have a partial rst
    // namespace, and a missing scenes array can crash boot before the UI mounts.
    const data = chat_metadata[NAMESPACE];
    if (!Array.isArray(data.scenes)) data.scenes = [];
    if (data.pendingUpdates === undefined) data.pendingUpdates = null;
    if (data.pendingMilestoneScan === undefined) data.pendingMilestoneScan = null;
    if (data.pendingConditionScan === undefined) data.pendingConditionScan = null;
    if (!Array.isArray(data.presentCharacters)) data.presentCharacters = [];
    if (!data.presenceModes || typeof data.presenceModes !== "object" || Array.isArray(data.presenceModes)) data.presenceModes = {};
    if (typeof data.messageCounter !== "number") data.messageCounter = 0;
    if (typeof data.sidecarRetryDue !== "boolean") data.sidecarRetryDue = false;
    if (!Number.isInteger(data.sidecarReconciliationVersion) || data.sidecarReconciliationVersion < 0) data.sidecarReconciliationVersion = 0;
    if (!Object.prototype.hasOwnProperty.call(data, "sidecarPauseCadence")) data.sidecarPauseCadence = null;
    if (data.sidecarPauseCadence !== null && (typeof data.sidecarPauseCadence !== "object" || Array.isArray(data.sidecarPauseCadence))) data.sidecarPauseCadence = null;
    if (!data.characters || typeof data.characters !== "object" || Array.isArray(data.characters)) data.characters = {};
    if (!Array.isArray(data.folders)) data.folders = [];
    if (!Array.isArray(data.nameBlacklist)) data.nameBlacklist = [];
    if (scrubLegacyRelationshipEvidence(data)) {
        saveChatDebounced();
    }
}

/**
 * Get the full RST chat data object.
 * @returns {object}
 */
export function getChatData() {
    ensureChatNamespace();
    return chat_metadata[NAMESPACE];
}

/**
 * Get scenes array for this chat.
 * @returns {Array}
 */
export function getScenes() {
    ensureChatNamespace();
    if (!Array.isArray(chat_metadata[NAMESPACE].scenes)) {
        chat_metadata[NAMESPACE].scenes = [];
        saveChatDebounced();
    }
    return chat_metadata[NAMESPACE].scenes;
}

/**
 * Save the scenes array.
 * @param {Array} scenes
 */
export function saveScenes(scenes) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].scenes = Array.isArray(scenes) ? scenes : [];
    saveChatDebounced();
}

/**
 * Get pending updates for this chat.
 * @returns {object|null}
 */
export function getPendingUpdates() {
    ensureChatNamespace();
    return chat_metadata[NAMESPACE].pendingUpdates || null;
}

/**
 * Save pending updates.
 * @param {object|null} pending
 */
export function savePendingUpdates(pending) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].pendingUpdates = pending;
    saveChatDebounced();
}

/**
 * Pending retroactive milestone scan for the current chat. Kept per-chat so a
 * review from one roleplay can never leak into another.
 * @returns {Array|null}
 */
export function getPendingMilestoneScan() {
    ensureChatNamespace();
    return chat_metadata[NAMESPACE].pendingMilestoneScan || null;
}

/**
 * Save or clear the current chat's pending milestone backfill results.
 * @param {Array|null} results
 */
export function savePendingMilestoneScan(results) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].pendingMilestoneScan = results || null;
    saveChatDebounced();
}

export function getPendingConditionScan() {
    ensureChatNamespace();
    return chat_metadata[NAMESPACE].pendingConditionScan || null;
}

export function savePendingConditionScan(results) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].pendingConditionScan = results || null;
    saveChatDebounced();
}

/**
 * Pending lock-scan results for the current chat. Persisted so that dismissing the
 * review dialog does not throw away an expensive scan — it can be reopened.
 * @returns {Array|null}
 */
export function getPendingLockScan() {
    ensureChatNamespace();
    const pending = chat_metadata[NAMESPACE].pendingLockScan || null;
    if (scrubPendingLockEvidence(pending)) saveChatDebounced();
    return pending;
}

export function savePendingLockScan(results) {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].pendingLockScan = results || null;
    saveChatDebounced();
}

/**
 * Get present characters for this chat.
 * @returns {Array<string>} Array of character IDs
 */
export function getPresentCharacters() {
    ensureChatNamespace();
    if (!Array.isArray(chat_metadata[NAMESPACE].presentCharacters)) {
        chat_metadata[NAMESPACE].presentCharacters = [];
        saveChatDebounced();
    }
    return chat_metadata[NAMESPACE].presentCharacters;
}

/**
 * Save present characters list.
 * @param {Array<string>} charIds
 */
export function savePresentCharacters(charIds) {
    ensureChatNamespace();
    const safeIds = Array.isArray(charIds) ? [...new Set(charIds.filter((id) => typeof id === "string" && id))] : [];
    chat_metadata[NAMESPACE].presentCharacters = safeIds;
    const openScene = chat_metadata[NAMESPACE].scenes.find(scene => scene?.status === "open");
    if (openScene) openScene.charactersPresent = [...new Set([...(openScene.charactersPresent || []), ...safeIds])];

    // Keep presence-mode metadata aligned with the active list. Manual additions
    // default to unknown until the sidecar observes physical/remote evidence.
    const previousModes = chat_metadata[NAMESPACE].presenceModes || {};
    const nextModes = {};
    for (const id of safeIds) {
        const mode = String(previousModes[id] || "").toLowerCase();
        nextModes[id] = ["physical", "call", "surveillance", "message", "remote", "parallel"].includes(mode) ? mode : "unknown";
    }
    chat_metadata[NAMESPACE].presenceModes = nextModes;
    saveChatDebounced();
}

/**
 * Get per-character presence modes for the current chat.
 * @returns {Record<string, "physical"|"call"|"surveillance"|"message"|"remote"|"parallel"|"unknown">}
 */
export function getPresenceModes() {
    ensureChatNamespace();
    if (!chat_metadata[NAMESPACE].presenceModes
        || typeof chat_metadata[NAMESPACE].presenceModes !== "object"
        || Array.isArray(chat_metadata[NAMESPACE].presenceModes)) {
        chat_metadata[NAMESPACE].presenceModes = {};
        saveChatDebounced();
    }
    return chat_metadata[NAMESPACE].presenceModes;
}

/**
 * Save per-character presence modes, pruned to currently present character IDs.
 * @param {Record<string, string>} modes
 */
export function savePresenceModes(modes) {
    ensureChatNamespace();
    const presentIds = new Set(getPresentCharacters());
    const next = {};
    for (const [id, rawMode] of Object.entries(modes || {})) {
        if (!presentIds.has(id)) continue;
        const mode = String(rawMode || "").toLowerCase();
        next[id] = ["physical", "call", "surveillance", "message", "remote", "parallel"].includes(mode) ? mode : "unknown";
    }
    for (const id of presentIds) {
        if (!(id in next)) next[id] = "unknown";
    }
    chat_metadata[NAMESPACE].presenceModes = next;
    saveChatDebounced();
}

/**
 * Get the per-chat name blacklist.
 * @returns {Array<string>}
 */
export function getNameBlacklist() {
    ensureChatNamespace();
    if (!Array.isArray(chat_metadata[NAMESPACE].nameBlacklist)) {
        chat_metadata[NAMESPACE].nameBlacklist = [];
        saveChatDebounced();
    }
    return chat_metadata[NAMESPACE].nameBlacklist;
}

/**
 * Save the per-chat name blacklist.
 * @param {Array<string>} names
 */
export function saveNameBlacklist(names, immediate = false) {
    ensureChatNamespace();

    // Preserve display text, but dedupe by normalized match keys so variants like
    // "Morgan-san" and "Morgan san" don't need to be re-added forever.
    const cleaned = parseNameBlacklist(names);
    const seen = new Set();
    const deduped = [];
    for (const name of cleaned) {
        const keys = getNameMatchKeys(name);
        if (keys.length === 0) continue;
        if (keys.some((key) => seen.has(key))) continue;
        for (const key of keys) seen.add(key);
        deduped.push(name);
    }

    if (immediate) {
        return persistRstMutation((draft) => {
            draft.nameBlacklist = structuredClone(deduped);
            return structuredClone(deduped);
        }, {
            publish: ({ live, result }) => {
                live.nameBlacklist = structuredClone(Array.isArray(result) ? result : deduped);
            },
        });
    }

    chat_metadata[NAMESPACE].nameBlacklist = deduped;
    saveChatDebounced();
    return true;
}

/**
 * Add one or more names to the per-chat blacklist without duplicating variants.
 * @param {string|string[]} names
 * @param {boolean} [immediate]
 * @returns {boolean} true if the blacklist changed
 */
export function addNamesToBlacklist(names, immediate = false) {
    ensureChatNamespace();
    const current = [...getNameBlacklist()];
    const next = [...current];
    const currentKeys = nameKeysSet(current);
    let changed = false;

    for (const name of parseNameBlacklist(names)) {
        const keys = getNameMatchKeys(name);
        if (keys.length === 0) continue;
        if (keys.some((key) => currentKeys.has(key))) continue;
        next.push(name);
        for (const key of keys) currentKeys.add(key);
        changed = true;
    }

    if (changed) {
        return saveNameBlacklist(next, immediate);
    }
    return true;
}

/**
 * Get the message counter for sidecar scan frequency.
 * @returns {number}
 */
export function getMessageCounter() {
    ensureChatNamespace();
    return typeof chat_metadata[NAMESPACE].messageCounter === "number" ? chat_metadata[NAMESPACE].messageCounter : 0;
}

/**
 * Set and save the message counter.
 *
 * Historically this value was a simple ever-incrementing sidecar counter. It is
 * now treated as the live chat message count at the last sidecar scan/baseline.
 * Keeping the same field name preserves old chat metadata while allowing the
 * scheduler to recover when messages are deleted and SillyTavern renumbers the chat.
 *
 * @param {number} value
 * @returns {number} Saved counter value
 */
export function setMessageCounter(value) {
    ensureChatNamespace();
    const parsed = Number(value);
    const safeValue = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
    chat_metadata[NAMESPACE].messageCounter = safeValue;
    saveChatDebounced();
    return chat_metadata[NAMESPACE].messageCounter;
}

/**
 * Increment and save the message counter.
 * @returns {number} New counter value
 */
export function incrementMessageCounter() {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].messageCounter = (chat_metadata[NAMESPACE].messageCounter || 0) + 1;
    saveChatDebounced();
    return chat_metadata[NAMESPACE].messageCounter;
}

/**
 * Clamp the sidecar message counter to the current live chat size.
 *
 * This prevents deleted messages from stranding the sidecar scheduler in the
 * future. Example: a chat grows to message 170, then OOC messages are deleted
 * and the visible/live chat returns to 143. The saved counter must not remain
 * at 170, or the sidecar will act like it has already processed messages that
 * no longer exist.
 *
 * @param {number} liveMessageCount Current live chat.length / mesId + 1
 * @returns {{counter:number, previous:number, changed:boolean}}
 */
export function syncMessageCounterToLiveCount(liveMessageCount) {
    ensureChatNamespace();
    const parsed = Number(liveMessageCount);
    const live = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
    const previous = typeof chat_metadata[NAMESPACE].messageCounter === "number"
        ? chat_metadata[NAMESPACE].messageCounter
        : 0;

    if (previous > live) {
        chat_metadata[NAMESPACE].messageCounter = live;
        saveChatDebounced();
        return { counter: live, previous, changed: true };
    }

    return { counter: previous, previous, changed: false };
}



/**
 * Whether the current cadence checkpoint is awaiting a retry because the last
 * sidecar attempt failed or was rejected before committing presence state.
 * This belongs to the per-chat scheduler state (not UI-local state) so the
 * Home counter and scheduler cannot disagree after chat switches/rerenders.
 * @returns {boolean}
 */
export function getSidecarRetryDue() {
    ensureChatNamespace();
    return chat_metadata[NAMESPACE].sidecarRetryDue === true;
}

/**
 * Persist whether the current sidecar cadence checkpoint is retry-due.
 * @param {boolean} value
 * @returns {boolean}
 */
export function setSidecarRetryDue(value) {
    ensureChatNamespace();
    const next = Boolean(value);
    if (chat_metadata[NAMESPACE].sidecarRetryDue !== next) {
        chat_metadata[NAMESPACE].sidecarRetryDue = next;
        saveChatDebounced();
    }
    return chat_metadata[NAMESPACE].sidecarRetryDue;
}

/**
 * Version of the per-chat presence reconciliation contract already applied.
 * Existing chats without this field receive one full-window boundary catch-up
 * on their next valid scan, then return to ordinary transition-only behavior.
 */
export function getSidecarReconciliationVersion() {
    ensureChatNamespace();
    return Number.isInteger(chat_metadata[NAMESPACE].sidecarReconciliationVersion)
        ? Math.max(0, chat_metadata[NAMESPACE].sidecarReconciliationVersion)
        : 0;
}

export function setSidecarReconciliationVersion(value) {
    ensureChatNamespace();
    const parsed = Number(value);
    const next = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
    if (chat_metadata[NAMESPACE].sidecarReconciliationVersion !== next) {
        chat_metadata[NAMESPACE].sidecarReconciliationVersion = next;
        saveChatDebounced();
    }
    return next;
}

/**
 * Get the persisted sidecar pause snapshot for this chat.
 * The snapshot stores the live narrative-message count and cadence baseline at
 * the instant the sidecar was paused so resume can preserve exact progress.
 * @returns {{liveCount:number, baseline:number}|null}
 */
export function getSidecarPauseCadence() {
    ensureChatNamespace();
    const state = chat_metadata[NAMESPACE].sidecarPauseCadence;
    if (!state || typeof state !== "object" || Array.isArray(state)) return null;

    const liveCount = Number(state.liveCount);
    const baseline = Number(state.baseline);
    if (!Number.isFinite(liveCount) || !Number.isFinite(baseline)) return null;

    const safeLiveCount = Math.max(0, Math.floor(liveCount));
    const safeBaseline = Math.max(0, Math.min(Math.floor(baseline), safeLiveCount));
    return { liveCount: safeLiveCount, baseline: safeBaseline };
}

/**
 * Persist the sidecar cadence position at the moment of pause.
 * @param {number} liveMessageCount
 * @param {number} baseline
 * @returns {{liveCount:number, baseline:number}}
 */
export function saveSidecarPauseCadence(liveMessageCount, baseline) {
    ensureChatNamespace();
    const parsedLive = Number(liveMessageCount);
    const parsedBaseline = Number(baseline);
    const safeLiveCount = Number.isFinite(parsedLive) ? Math.max(0, Math.floor(parsedLive)) : 0;
    const safeBaseline = Number.isFinite(parsedBaseline)
        ? Math.max(0, Math.min(Math.floor(parsedBaseline), safeLiveCount))
        : 0;
    const state = { liveCount: safeLiveCount, baseline: safeBaseline };
    chat_metadata[NAMESPACE].sidecarPauseCadence = state;
    saveChatDebounced();
    return state;
}

/**
 * Clear the persisted pause snapshot after cadence has been restored.
 */
export function clearSidecarPauseCadence() {
    ensureChatNamespace();
    if (chat_metadata[NAMESPACE].sidecarPauseCadence !== null) {
        chat_metadata[NAMESPACE].sidecarPauseCadence = null;
        saveChatDebounced();
    }
}

/**
 * Reset the message counter.
 */
export function resetMessageCounter() {
    ensureChatNamespace();
    chat_metadata[NAMESPACE].messageCounter = 0;
    chat_metadata[NAMESPACE].sidecarRetryDue = false;
    chat_metadata[NAMESPACE].sidecarReconciliationVersion = 0;
    saveChatDebounced();
}

/**
 * Persist chat data to disk.
 */
export function persistChatData() {
    saveChatDebounced();
}

// ─── Default Settings ─────────────────────────────────────

/**
 * Returns the default settings object.
 * @returns {object}
 */
export function getDefaultSettings() {
    return {
        enabled: true,

        // Debug F12 logging: when true, routine [RST] activity logs appear in the
        // browser console. Warnings and errors always show regardless. Off by default.
        debug: false,

        // No-think soft switch: append "/no_think" to each LLM call to disable
        // reasoning on supporting models (Qwen3, etc.). Harmless to others.
        noThink: false,
        // No-think hard switch: also send API params (think/enable_thinking=false).
        // Off by default — some backends error on unknown body keys.
        noThinkHard: false,
        // Per-profile no-think, keyed by connection profile ID. Take precedence
        // over the blanket booleans above when present.
        noThinkProfiles: {},
        noThinkHardProfiles: {},

        connections: {
            statUpdateLLM: "",
            sidecarLLM: "",
            autoGenLLM: "",
        },

        messagesToScan: 10,
        scanFrequency: 5,
        milestonesPerPage: 5,
        sidecarPaused: false,
        newCharPopup: true,
        debugMissedCharacterScan: {
            messageCount: 30,
            chunkSize: 5,
        },
        statChangeRange: { min: -5, max: 5 },
        criticalChanges: {
            enabled: true,
            chance: 15,       // % chance an LLM-flagged stat actually goes critical (default; existing saved values are preserved)
            multiplier: 3,    // critical changes get this x the normal range ceiling
        },
        hardLocks: {
            enabled: true,   // enforce per-stat hard caps; criticals can raise them
        },
        softLocks: {
            enabled: true,   // enforce conditional caps that auto-unlock when met
            maxActive: 1,    // max simultaneous active soft locks per character (1-3); a CEILING, not a target
        },
        sceneSummaryPrompt:
            "Write a concise scene summary for internal reference. Include: key events, emotional turning points, characters present, and any significant relationship shifts. Keep it clinical and factual — this is a note for future analysis, not a narrative retelling.",

        batchScan: {
            sceneDetectionMaxTokens: 4000,
            initialStatMaxTokens: 3000,
            requestsPerMinute: 10,
            maxRetries: 3,
            baseRetryDelay: 1000,
            perSceneDelay: 0,
            interPhaseDelay: 0,
            combineRanges: true,
        },

        injection: {
            injectStats: true,
            injectProfile: true,
            format: "stats_and_narrative",
            placement: "above_card",
            passiveLibraryRef: false,
            statToolEnabled: true,
            libraryRefDepth: 2,
            libraryRefRole: "system",
        },
    };
}
