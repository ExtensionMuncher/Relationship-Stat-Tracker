import { buildIdentityRegistry } from "../lib/nameIdentity.js";
import { captureChatScope } from "../lib/chatScope.js";
/**
 * batchScan.js — Full chat history batch scan
 * Scans existing chat history, auto-detects scene boundaries, identifies characters,
 * creates profiles for unknown names, and generates initial scene summaries + stat blocks.
 *
 * Non-compounding: Skips message ranges already covered by existing scenes.
 */

import { chat } from "../../../../../script.js";
import { getContext } from "../../../../extensions.js";
import { makeRequest, reportProgress, updateRateLimiterSettings } from "./connections.js";
import { getSettings, getNameBlacklist, isNameBlacklisted } from "../data/storage.js";
import { getScenes, saveScenes } from "../data/storage.js";
import { findCharacterByName, findCharacterByFuzzyName, createCharacter, updateCharacterStats, getCharacterProfile, addUpdateLogEntry, updateCharacterProfile, getAllCharacters, getCharacterNameVariants, STAT_CATEGORIES, STAT_NAMES } from "../data/characters.js";
import { initSceneCounter, updateSceneSummary, updateSceneTitle } from "../data/scenes.js";
import { showPanelLoading, hidePanelLoading } from "../ui/panel.js";
import { dlog } from "../lib/debug.js";
import { isNarrativeMessage } from "../lib/chatMessages.js";
import { inferActivePresenceMode } from "./sidecar.js";
import { hasGroundedRelationshipEvidence, buildEstablishedCharacterUpdate, isUnestablishedCharacter } from "./statUpdate.js";
import { isMeaningfulCharacterUpdate } from "../data/approval.js";

// ─── Constants ─────────────────────────────────────────────

const EXCLUDED_NAMES = new Set(["{{user}}", "user", "User"]);

/**
 * Build reusable full-history chunks for maintenance/backfill scanners.
 *
 * This deliberately reuses Batch Scan's visible-message indexing and existing
 * scene ranges so milestone/lock backfills speak the same "message number"
 * dialect as the rest of RST. Closed scenes are treated as atomic boundaries
 * where practical; uncovered history is still included so the scan remains a
 * true full-history pass rather than "scene summaries only".
 *
 * @param {{maxMessages?: number, maxChars?: number}} [options]
 * @returns {Array<{start:number,end:number,sceneIds:string[],characterIds:string[],messages:Array,text:string}>}
 */
export function buildHistoricalScanChunks(options = {}) {
    const maxMessages = Math.max(10, Math.min(100, Number(options.maxMessages) || 30));
    const maxChars = Math.max(20000, Math.min(120000, Number(options.maxChars) || 60000));
    const visibleMessages = Array.isArray(chat) ? chat : [];
    if (visibleMessages.length === 0) return [];

    const closedScenes = (getScenes() || [])
        .filter((scene) => scene && scene.status === "closed" && Number.isInteger(scene.messageStart) && Number.isInteger(scene.messageEnd))
        .map((scene) => ({
            id: String(scene.id || ""),
            start: Math.max(0, scene.messageStart),
            end: Math.min(visibleMessages.length - 1, scene.messageEnd),
            characterIds: Array.isArray(scene.charactersPresent) ? scene.charactersPresent.filter(Boolean) : [],
        }))
        .filter((scene) => scene.end >= scene.start)
        .sort((a, b) => a.start - b.start || a.end - b.end);

    // Convert scene ranges + gaps into non-overlapping atomic segments. Existing
    // Batch Scan scenes guide chunk boundaries, but gaps are preserved too.
    const segments = [];
    let cursor = 0;
    for (const scene of closedScenes) {
        if (scene.end < cursor) continue;
        const start = Math.max(cursor, scene.start);
        if (start > cursor) {
            segments.push({ start: cursor, end: start - 1, sceneIds: [], characterIds: [] });
        }
        segments.push({ start, end: scene.end, sceneIds: scene.id ? [scene.id] : [], characterIds: [...scene.characterIds] });
        cursor = scene.end + 1;
    }
    if (cursor < visibleMessages.length) {
        segments.push({ start: cursor, end: visibleMessages.length - 1, sceneIds: [], characterIds: [] });
    }
    if (segments.length === 0) {
        segments.push({ start: 0, end: visibleMessages.length - 1, sceneIds: [], characterIds: [] });
    }

    const chunks = [];
    let current = null;

    function pushCurrent() {
        if (!current) return;
        const messages = [];
        const lines = [];
        for (let i = current.start; i <= current.end; i++) {
            const m = visibleMessages[i];
            if (!isNarrativeMessage(m)) continue;
            const speaker = String(m.name || "Unknown");
            const text = String(m.mes || "");
            messages.push({ index: i, name: speaker, isUser: !!m.is_user, text });
            lines.push(`[${i}] ${speaker}: ${text}`);
        }
        chunks.push({
            start: current.start,
            end: current.end,
            sceneIds: [...current.sceneIds],
            characterIds: [...current.characterIds],
            messages,
            text: lines.join("\n"),
        });
        current = null;
    }

    function appendRange(start, end, sceneIds = [], characterIds = []) {
        let partStart = start;
        while (partStart <= end) {
            let partEnd = partStart - 1;
            let chars = 0;
            let count = 0;
            while (partEnd + 1 <= end && count < maxMessages) {
                const nextIndex = partEnd + 1;
                const m = visibleMessages[nextIndex];
                const nextChars = isNarrativeMessage(m)
                    ? String(m?.mes || "").length + String(m?.name || "").length + 16
                    : 0;
                if (count > 0 && chars + nextChars > maxChars) break;
                partEnd = nextIndex;
                chars += nextChars;
                count++;
            }
            if (partEnd < partStart) partEnd = partStart;

            const partCount = partEnd - partStart + 1;
            if (!current) {
                current = { start: partStart, end: partEnd, sceneIds: new Set(sceneIds), characterIds: new Set(characterIds), approxChars: chars };
            } else {
                const combinedCount = partEnd - current.start + 1;
                if (combinedCount > maxMessages || current.approxChars + chars > maxChars) {
                    pushCurrent();
                    current = { start: partStart, end: partEnd, sceneIds: new Set(sceneIds), characterIds: new Set(characterIds), approxChars: chars };
                } else {
                    current.end = partEnd;
                    current.approxChars += chars;
                    for (const id of sceneIds) current.sceneIds.add(id);
                    for (const id of characterIds) current.characterIds.add(id);
                }
            }
            partStart = partEnd + 1;
        }
    }

    for (const segment of segments) {
        appendRange(segment.start, segment.end, segment.sceneIds, segment.characterIds);
    }
    pushCurrent();

    return chunks;
}

/**
 * Normalize a name for comparison by stripping parenthetical annotations,
 * normalizing diacritics (ō -> o, ū -> u, etc.), and lowercasing.
 * This allows LLM-returned names like "Alex Morgan" or "Jordan Lee (referenced)"
 * to match chat speaker names like "Alex Morgan" or "Jordan Lee".
 * @param {string} name
 * @returns {string} Normalized name, or empty string if name is invalid.
 */
function normalizeNameForComparison(name) {
    if (!name) return "";
    let cleaned = name
        // Strip parenthetical annotations: "(referenced)", "(Jordan)", etc.
        .replace(/\s*\([^)]*\)\s*/g, "")
        .trim();
    if (!cleaned) return "";
    // Normalize Unicode diacritics: decompose (NFD) then strip combining marks
    cleaned = cleaned.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return cleaned.toLowerCase().trim();
}

/**
 * Validate one scene-detection name against the actual messages in that scene.
 * Sender metadata is accepted when it directly names the character; otherwise
 * the same active-presence evidence rules used by the sidecar must succeed.
 * Mention-only, historical, hypothetical, document-only, and reference-object
 * names therefore cannot enter Batch Scan's profile-creation roster.
 */
function isBatchSceneCharacterGrounded(name, sceneMessages, personaName = "") {
    const registry = buildIdentityRegistry(getAllCharacters());
    if (registry.lookupKnown(name).status === "ambiguous") return false;
    const profile = findCharacterByFuzzyName(name) || findCharacterByName(name);
    const variants = profile ? getCharacterNameVariants(profile).filter(v => registry.isUniqueFor(v, profile.id)) : [name];
    const normalizedVariants = new Set(variants.map(normalizeNameForComparison).filter(Boolean));

    for (const message of sceneMessages) {
        if (!isNarrativeMessage(message)) continue;
        if (!message.is_user && normalizedVariants.has(normalizeNameForComparison(message.name || ""))) return true;
        for (const variant of variants) {
            if (inferActivePresenceMode(message, variant, personaName) !== "unknown") return true;
        }
    }
    return false;
}

/**
 * Ground every LLM-proposed scene roster against its own message range before
 * any profile is created or any scene object is persisted.
 */
function validateBatchSceneRosters(detectedScenes, allMessages, personaName = "") {
    return detectedScenes.map((scene) => {
        const start = Math.max(0, Number(scene.messageStart) || 0);
        const end = Math.min(allMessages.length - 1, Number(scene.messageEnd) || start);
        const sceneMessages = allMessages.slice(start, end + 1);
        const accepted = [];
        const seen = new Set();
        for (const rawName of (Array.isArray(scene.characters) ? scene.characters : [])) {
            const name = String(rawName || "").trim();
            const key = normalizeNameForComparison(name);
            if (!key || seen.has(key)) continue;
            if (!isBatchSceneCharacterGrounded(name, sceneMessages, personaName)) {
                dlog(`[RST] Batch roster rejected reference-only/unverified name "${name}" for scene ${start}-${end}.`);
                continue;
            }
            accepted.push(name);
            seen.add(key);
        }
        return { ...scene, characters: accepted };
    });
}

// ─── Main Entry Point ─────────────────────────────────────

/**
 * Run a full batch scan of the current chat.
 * Orchestrates all 4 phases:
 *   1. Scene detection (autoGenLLM)
 *   2. Character profile creation for unknown names
 *   3. Scene object creation
 *   4. Initial summary + stat generation (statUpdateLLM)
 *
 * Non-compounding: Skips message ranges already covered by existing scenes.
 *
 * @returns {Promise<{scenesCreated: number, profilesCreated: string[]}>}
 */
export async function runBatchScan() {
    const rstScope1 = captureChatScope();

    const settings = getSettings();
    const autoGenProfile = settings.connections.autoGenLLM;
    const statUpdateProfile = settings.connections.statUpdateLLM;

    // Sync rate limiter settings before starting
    updateRateLimiterSettings(settings.batchScan || {});

    const scanStartTime = Date.now();
    const bsSettings = settings.batchScan || {};

    if (!autoGenProfile) {
        toastr?.warning?.("Batch scan requires an Auto-Gen LLM profile. Configure one in Settings > Connection profiles.");
        return { scenesCreated: 0, profilesCreated: [] };
    }

    if (!statUpdateProfile) {
        toastr?.warning?.("Batch scan requires a Stat Update LLM profile. Configure one in Settings > Connection profiles.");
        return { scenesCreated: 0, profilesCreated: [] };
    }

    if (!chat || chat.length < 3) {
        toastr?.warning?.("Chat history is too short for batch scan (need at least 3 messages).");
        return { scenesCreated: 0, profilesCreated: [] };
    }

    // ─── Existing-stats guard ─────────────────────────────
    // Prevent batch scan from overwriting existing character stats with absolute values.
    // Batch scan generates absolute stat values (-100 to 100) which would obliterate any
    // existing scene-derived deltas. If any character has non-zero stats, warn and abort.
    const allProfiles = getAllCharacters();
    const hasExistingStats = Object.values(allProfiles).some((profile) =>
        profile?.stats && Object.values(profile.stats).some((catStats) =>
            catStats && Object.values(catStats).some((val) => val !== 0)
        )
    );
    if (hasExistingStats) {
        toastr?.warning?.(
            "Batch scan cannot run on characters with existing relationship stats. " +
            "Batch scan generates absolute values that would overwrite incremental changes from scene updates. " +
            "Use individual scene processing for ongoing roleplays.",
            "RST Batch Scan",
            { timeOut: 0, extendedTimeOut: 0, closeButton: true, preventDuplicates: true }
        );
        hidePanelLoading();
        return { scenesCreated: 0, profilesCreated: [] };
    }

    showPanelLoading("Batch scan: Analyzing chat for scene boundaries...");

    const existingScenes = getScenes();

    // Preserve ST's absolute positions while excluding non-narrative records
    // from every prompt built below.
    // Preserve original SillyTavern indices. Prompts filter each range with
    // isNarrativeMessage(), but scene/evidence references remain absolute.
    const allMessages = structuredClone(chat);
    const narrativeCount = chat.filter(isNarrativeMessage).length;
    dlog(`[RST] Processing ${narrativeCount} narrative messages out of ${chat.length} total (${chat.length - narrativeCount} excluded)`);

    // Non-compounding: determine unprocessed message ranges (only within visible messages)
    const ranges = getUnprocessedRanges(existingScenes, allMessages.length, 0);
    if (ranges.length === 0) {
        toastr?.info?.("All messages already covered by existing scenes. Nothing to scan.");
        hidePanelLoading();
        return { scenesCreated: 0, profilesCreated: [] };
    }

    toastr?.info?.("Batch scan: Analyzing chat for scene boundaries...");

    // Calculate expected API calls for progress tracking
    // If combineRanges is enabled, Phase 1 makes 1 call (all ranges merged).
    // Otherwise, it makes 1 call per range (may be more if ranges are chunked >500).
    const combineRanges = bsSettings.combineRanges !== false;
    const expectedPhase1Calls = combineRanges ? 1 : ranges.length;
    let totalApiCalls = expectedPhase1Calls; // Will be updated after Phase 3 when we know Phase 4 count
    let completedApiCalls = 0;

    reportProgress({
        phase: 1, totalPhases: 4,
        label: "Detecting scenes",
        current: 0, total: totalApiCalls,
        detail: `Analyzing ${ranges.length} message range(s) for scene boundaries...`,
        elapsed: 0,
    });

    // Phase 1: Detect scenes via LLM (pass combineRanges flag)
    let detectedScenes = await rstScope1.wait(() => (detectScenes(allMessages, ranges, autoGenProfile, settings, combineRanges)));
    completedApiCalls += 1; // Phase 1 counts as one progress step

    reportProgress({
        phase: 1, totalPhases: 4,
        label: "Scene detection complete",
        current: completedApiCalls, total: totalApiCalls,
        detail: `Detected ${detectedScenes.length} scenes across ${ranges.length} range(s)`,
        elapsed: Date.now() - scanStartTime,
    });
    dlog("[RST-DEBUG] Phase 1 complete. Detected scenes:", JSON.stringify(detectedScenes, null, 2));
    // Log unique character names found across all scenes
    const charNamesFromLLM = new Set();
    for (const s of detectedScenes) { for (const n of s.characters) charNamesFromLLM.add(n); }
    dlog("[RST-DEBUG] All character names from LLM:", [...charNamesFromLLM]);

    if (!detectedScenes || detectedScenes.length === 0) {
        toastr?.warning?.("Batch scan: No scenes detected in the chat history.");
        hidePanelLoading();
        return { scenesCreated: 0, profilesCreated: [] };
    }

    const personaNameForRoster = getContext().name1
        || allMessages.find((message) => isNarrativeMessage(message) && message.is_user)?.name
        || "";
    detectedScenes = validateBatchSceneRosters(detectedScenes, allMessages, personaNameForRoster);
    dlog("[RST-DEBUG] Grounded Batch Scan scene rosters:", JSON.stringify(detectedScenes.map((scene) => ({
        start: scene.messageStart, end: scene.messageEnd, characters: scene.characters,
    }))));

    // Phase 2: Create profiles only from names grounded as active scene participants.
    // Detect the user's persona name from chat messages
    const userNameFromChat = allMessages.find(m => isNarrativeMessage(m) && m.is_user)?.name || "";
    const userNamesToExclude = new Set([...EXCLUDED_NAMES, userNameFromChat, ...(getNameBlacklist() || [])]);
    const profilesCreated = [];
    const allCharNames = new Set();

    // Scene detection is advisory only. validateBatchSceneRosters() has already
    // grounded every name against active evidence in that scene, so Phase 2 can
    // now consume one validated roster regardless of single-card or multi-card RP.
    for (const scene of detectedScenes) {
        for (const name of scene.characters) {
            if (isNameBlacklisted(name, [...userNamesToExclude])) continue;
            if (!normalizeNameForComparison(name)) continue;
            allCharNames.add(name);
        }
    }
    dlog("[RST-DEBUG] Phase 2: Character names to create profiles for:", [...allCharNames]);

    for (const name of allCharNames) {
        if (buildIdentityRegistry(getAllCharacters()).lookupKnown(name).status === "ambiguous") continue;
        const existing = findCharacterByFuzzyName(name) || findCharacterByName(name);
        if (!existing) {
            const existingIds = new Set(getAllCharacters().map((profile) => profile.id));
            const newProfile = createCharacter(name, { source: "auto_generated", automatic: true });
            if (!newProfile) {
                dlog(`[RST-DEBUG] Character creation blocked for ambiguous identity: "${name}"`);
                continue;
            }
            if (!existingIds.has(newProfile.id)) {
                profilesCreated.push(name);
                dlog(`[RST-DEBUG] Created character profile: "${name}" -> id: ${newProfile.id}`);
            } else {
                dlog(`[RST-DEBUG] Character resolved to existing canonical profile: "${name}" -> id: ${newProfile.id}`);
            }
        } else {
            dlog(`[RST-DEBUG] Character already exists: "${name}" -> id: ${existing.id}`);
        }
    }
    dlog("[RST-DEBUG] Profiles created:", profilesCreated);

    // Phase 3: Create scene objects
    const createdScenes = [];
    initSceneCounter(); // Ensure counter is up-to-date

    for (const detected of detectedScenes) {
        const charIds = detected.characters
            .map((name) => {
    if (!rstScope1.isCurrent()) return;

                const profile = findCharacterByFuzzyName(name) || findCharacterByName(name);
                if (!profile) {
                    console.warn(`[RST-DEBUG] findCharacterByName returned null for "${name}"`);
                }
                return profile ? profile.id : null;
            })
            .filter(Boolean);
        dlog(`[RST-DEBUG] Scene ${detected.messageStart}-${detected.messageEnd}: characters=${JSON.stringify(detected.characters)} -> charIds=${JSON.stringify(charIds)}`);

        // Determine if {{user}} (resolved persona name) is present in this scene.
        // If the persona name is "{{user}}" or empty (can't resolve), default to true
        // since the parser strips "{{user}}" from scene characters before Phase 3.
        // Missing relevance from older responses remains eligible for analysis;
        // absence from a character roster is not evidence of no exposure.
        const hasUserInteraction = detected.hasPlayerRelevantInvolvement !== false;

        // Create scene as closed (historical)
        const scenes = getScenes();
        const counterMatch = scenes
            .map((s) => s.id.match(/scene_(\d+)/))
            .filter(Boolean)
            .map((m) => parseInt(m[1], 10));
        const nextNum = counterMatch.length > 0 ? Math.max(...counterMatch) + 1 : scenes.length + 1;

        const newScene = {
            id: `scene_${nextNum}`,
            status: "closed",
            messageStart: detected.messageStart,
            messageEnd: detected.messageEnd,
            charactersPresent: charIds,
            llmSummary: "",
            timestamp: Date.now(),
            hasUserInteraction,
        };

        scenes.push(newScene);
        saveScenes(scenes);
        createdScenes.push(newScene);
    }

    // Sync module-level scene counter so manual scene creation continues from the correct number
    initSceneCounter();

    // ─── Phase 4: Generate summaries + initial stat blocks ──
    // Update total API calls now that we know how many scenes need stat generation
    const scenesNeedingStats = createdScenes.filter(s => s.hasUserInteraction);
    const totalPhase4Calls = scenesNeedingStats.length;
    totalApiCalls = expectedPhase1Calls + totalPhase4Calls;

    reportProgress({
        phase: 3, totalPhases: 4,
        label: "Creating scenes",
        current: completedApiCalls, total: totalApiCalls,
        detail: `${createdScenes.length} scene objects created. ${totalPhase4Calls} scenes need stat generation.`,
        elapsed: Date.now() - scanStartTime,
    });

    // Inter-phase delay between scene creation (Phase 3) and stat generation (Phase 4)
    const interPhaseDelay = bsSettings.interPhaseDelay || 0;
    if (interPhaseDelay > 0) {
        dlog(`[RST] Inter-phase delay: waiting ${interPhaseDelay}ms before Phase 4...`);
        reportProgress({
            phase: 3, totalPhases: 4,
            label: "Inter-phase cool-down",
            current: completedApiCalls, total: totalApiCalls,
            detail: `Waiting ${interPhaseDelay}ms before generating stats...`,
            elapsed: Date.now() - scanStartTime,
        });
        await rstScope1.wait(() => (new Promise(r => setTimeout(r, interPhaseDelay))));
    }

    const perSceneDelay = bsSettings.perSceneDelay || 0;
    let scenesProcessed = 0;
    for (let sceneIdx = 0; sceneIdx < createdScenes.length; sceneIdx++) {
        const scene = createdScenes[sceneIdx];
        try {
            toastr?.info?.(`Batch scan: Processing scene ${scene.id} (${scene.messageStart}-${scene.messageEnd})...`);

            // Skip stat generation for scenes without {{user}} interaction
            if (!scene.hasUserInteraction) {
                dlog(`[RST] Scene ${scene.id} (${scene.messageStart}-${scene.messageEnd}): No {{user}} interaction — saving scene as reference only, skipping stat generation.`);
                updateSceneSummary(scene.id, "(Reference only — no relationship-relevant player exposure in this scene)");
                scenesProcessed++;
                continue;
            }

            // Filter out hidden (is_system) messages from the scene data sent to the LLM
            const sceneMessages = allMessages.slice(scene.messageStart, scene.messageEnd + 1).filter(isNarrativeMessage);
            const characters = scene.charactersPresent
                .map((id) => getCharacterProfile(id))
                .filter(Boolean);

            if (sceneMessages.length === 0 || characters.length === 0) {
                // Count as completed even though no API call was made (progress tracking consistency)
                completedApiCalls++;
                reportProgress({
                    phase: 4, totalPhases: 4,
                    label: "Generating stats",
                    current: completedApiCalls, total: totalApiCalls,
                    detail: `[${completedApiCalls - expectedPhase1Calls}/${totalPhase4Calls}] ${scene.id}: No data to process`,
                    elapsed: Date.now() - scanStartTime,
                });
                scenesProcessed++;
                continue;
            }

            reportProgress({
                phase: 4, totalPhases: 4,
                label: "Generating stats",
                current: completedApiCalls, total: totalApiCalls,
                detail: `[${completedApiCalls - expectedPhase1Calls + 1}/${totalPhase4Calls}] Processing ${scene.id} (messages ${scene.messageStart}-${scene.messageEnd})...`,
                elapsed: Date.now() - scanStartTime,
            });

            const result = await rstScope1.wait(() => (generateInitialStats(sceneMessages, characters, statUpdateProfile, settings)));

            completedApiCalls++;

            // Save scene summary
            if (result.sceneSummary) {
                updateSceneSummary(scene.id, result.sceneSummary);
            }

            // Save scene title (if generated)
            if (result.sceneTitle) {
                updateSceneTitle(scene.id, result.sceneTitle);
            }

            // Apply initial stats + save commentary/log to character profiles
            for (const charUpdate of result.characterUpdates) {
                const profile = getCharacterProfile(charUpdate.characterId);
                if (profile && isMeaningfulCharacterUpdate(charUpdate, profile)) {
                    updateCharacterStats(charUpdate.characterId, charUpdate.statsAfter);

                    // Save narrative summary and dynamic title
                    if (charUpdate.narrativeSummary) {
                        updateCharacterProfile(charUpdate.characterId, { narrativeSummary: charUpdate.narrativeSummary });
                    }
                    if (charUpdate.dynamicTitleAfter) {
                        updateCharacterProfile(charUpdate.characterId, { dynamicTitle: charUpdate.dynamicTitleAfter });
                    }

                    // Log the update with commentary
                    addUpdateLogEntry(charUpdate.characterId, {
                        timestamp: Date.now(),
                        statsBefore: charUpdate.statsBefore || {},
                        statsAfter: charUpdate.statsAfter,
                        commentary: charUpdate.commentary || {},
                        sceneId: scene.id,
                        source: "batch_scan",
                    });
                }
            }

            // Report progress after successful scene processing
            reportProgress({
                phase: 4, totalPhases: 4,
                label: "Generating stats",
                current: completedApiCalls, total: totalApiCalls,
                detail: `[${completedApiCalls - expectedPhase1Calls}/${totalPhase4Calls}] ${scene.id}: Complete`,
                elapsed: Date.now() - scanStartTime,
            });

            scenesProcessed++;

            // Per-scene delay (skip after the last scene)
            if (perSceneDelay > 0 && sceneIdx < createdScenes.length - 1) {
                dlog(`[RST] Per-scene delay: waiting ${perSceneDelay}ms before next scene...`);
                await rstScope1.wait(() => (new Promise(r => setTimeout(r, perSceneDelay))));
            }
        } catch (err) {
        rstScope1.assertCurrent();

            console.error(`[RST] Batch scan: Failed to process scene ${scene.id}:`, err);
            throw new Error(`Batch scan stopped at ${scene.id}. Earlier scene results remain saved; process this and later scenes individually. ${err.message || ""}`);
        }
    }

    hidePanelLoading();
    toastr?.success?.(`Batch scan complete: ${createdScenes.length} scenes created, ${profilesCreated.length} profiles generated.`);

    return {
        scenesCreated: createdScenes.length,
        profilesCreated,
    };
}

// ─── Phase 1: Scene Detection ─────────────────────────────

/**
 * Detect scene boundaries and character names via LLM.
 * Processes messages in configurable chunks to avoid token limits.
 * @param {Array} allMessages - Full chat array
 * @param {Array<{start: number, end: number}>} ranges - Unprocessed message ranges
 * @param {string} profileName - autoGenLLM profile name
 * @param {object} settings - Full RST settings object
 * @returns {Promise<Array<{messageStart: number, messageEnd: number, characters: string[]}>>}
 */
async function detectScenes(allMessages, ranges, profileName, settings, combineRanges = false) {
    const rstScope2 = captureChatScope();

    const systemPrompt = buildSceneDetectionSystemPrompt();
    const maxTokens = settings.batchScan?.sceneDetectionMaxTokens ?? 6000;
    const MAX_UNCHUNKED_SIZE = 500; // Safety guard: only chunk ranges > 500 messages
    const allScenes = [];

    // When combineRanges is enabled, merge all small ranges into a single API call
    // Build blacklist set for scene detection character filtering
    const _sceneBlacklist = new Set(getNameBlacklist() || []);

    if (combineRanges && ranges.length > 1) {
        const totalMessages = ranges.reduce((sum, r) => sum + (r.end - r.start + 1), 0);
        if (totalMessages <= MAX_UNCHUNKED_SIZE) {
            dlog(`[RST] Combining ${ranges.length} ranges (${totalMessages} total messages) into single scene detection call.`);
            const requestPrompt = buildSceneDetectionRequest(allMessages, ranges);
            const result = await rstScope2.wait(() => (makeRequest(profileName, systemPrompt, requestPrompt, maxTokens)));
            if (result) {
                dlog(`[RST-DEBUG] Scene detection LLM response (combined ${ranges.length} ranges):`, result.substring(0, 500));
                const parsed = parseSceneDetectionResponse(result, ranges, _sceneBlacklist);
                dlog(`[RST-DEBUG] Parsed scenes from combined ranges:`, JSON.stringify(parsed.map(s => ({ start: s.messageStart, end: s.messageEnd, chars: s.characters }))));
                allScenes.push(...parsed);
            }
            return allScenes;
        }
        dlog(`[RST] Combined ranges skipped: ${totalMessages} total messages exceeds ${MAX_UNCHUNKED_SIZE}. Processing per-range.`);
    }

    for (const range of ranges) {
        const messageCount = range.end - range.start + 1;

        if (messageCount <= MAX_UNCHUNKED_SIZE) {
            // Send the full range in a single LLM call for natural boundary detection
            // This avoids artificial cuts at fixed intervals
            const requestPrompt = buildSceneDetectionRequest(allMessages, [range]);
            const result = await rstScope2.wait(() => (makeRequest(profileName, systemPrompt, requestPrompt, maxTokens)));
            if (result) {
                dlog(`[RST-DEBUG] Scene detection LLM response (range ${range.start}-${range.end}):`, result.substring(0, 500));
                const parsed = parseSceneDetectionResponse(result, [range], _sceneBlacklist);
                dlog(`[RST-DEBUG] Parsed scenes from range ${range.start}-${range.end}:`, JSON.stringify(parsed.map(s => ({start: s.messageStart, end: s.messageEnd, chars: s.characters}))));
                allScenes.push(...parsed);
            }
        } else {
            // Very large range: use overlapping windows for context continuity
            const OVERLAP = 10; // Include last 10 messages of previous window
            for (let cs = range.start; cs <= range.end; cs += (MAX_UNCHUNKED_SIZE - OVERLAP)) {
                const ce = Math.min(cs + MAX_UNCHUNKED_SIZE - 1, range.end);
                const windowRange = { start: cs, end: ce };
                const requestPrompt = buildSceneDetectionRequest(allMessages, [windowRange]);
                const result = await rstScope2.wait(() => (makeRequest(profileName, systemPrompt, requestPrompt, maxTokens)));
                if (result) {
                    dlog(`[RST-DEBUG] Scene detection LLM response (window ${cs}-${ce}):`, result.substring(0, 500));
                    // Only take scenes within the non-overlapping portion
                    const nonOverlapStart = cs + (cs > range.start ? OVERLAP : 0);
                    const parsed = parseSceneDetectionResponse(result, [windowRange], _sceneBlacklist);
                    dlog(`[RST-DEBUG] Parsed window scenes:`, JSON.stringify(parsed.map(s => ({start: s.messageStart, end: s.messageEnd, chars: s.characters}))));
                    const windowScenes = parsed.filter((s) => s.messageStart >= nonOverlapStart);
                    allScenes.push(...windowScenes);
                }
            }
        }
    }

    return allScenes;
}

/**
 * Build the system prompt for scene detection.
 * @returns {string}
 */
function buildSceneDetectionSystemPrompt() {
    return `You are a scene analysis assistant. Your job is to analyze chat conversations and identify logical scene boundaries and character appearances.

# SCENE DEFINITION:
A "scene" is a substantial narrative unit with a consistent setting, time period, and group of interacting characters. Scenes represent meaningful story segments where characters interact, develop, and drive the plot forward. Scene boundaries occur when:
- The topic or activity changes significantly
- Characters enter or leave
- There's a notable time skip or location change

# CRITICAL — MINIMUM SCENE SIZE:
- Each scene MUST span at least 15 messages. Do not create scenes shorter than 15 messages.
- If a group of messages is too short to form a proper scene, merge it with adjacent messages or leave it unmarked.
- Only create scene boundaries where there's a clear, meaningful narrative shift.
- Avoid fragmenting conversations into many tiny scenes — scenes should represent real story arcs.

# RULES:
- Scenes must not overlap
- Scene boundaries should be clean message breaks (whole messages)
- Identify characters by reading the message CONTENT — list each distinct character who appears or is actively participating, regardless of the sender label. In multi-character roleplay, all messages may share the same sender label (the {{char}} card name), so you MUST infer characters from what is written.
- Exclude "{{user}}" or "User" from the character list — only list non-user characters
- Exclude descriptive titles or narrative descriptors (e.g., "the narrator", "storyteller") — only list actual character names

- Set hasPlayerRelevantInvolvement to true for direct interaction OR meaningful observation, remote influence, or learning/reacting to the persona in a parallel scene. Example: an NPC tells a distant character how {{user}} handled a dangerous situation, and the character re-evaluates them. Mere mention without exposure/reaction is insufficient.
# RESPONSE FORMAT — return ONLY valid JSON:
{
  "scenes": [
    {
      "messageStart": <int>,
      "messageEnd": <int>,
      "characters": ["Character1", "Character2"],
      "hasPlayerRelevantInvolvement": true
    }
  ]
}`;
}

/**
 * Build the request prompt with message ranges for scene detection.
 * @param {Array} allMessages - Full chat
 * @param {Array<{start: number, end: number}>} ranges - Ranges to analyze
 * @returns {string}
 */
function buildSceneDetectionRequest(allMessages, ranges) {
    const parts = [];

    parts.push("Analyze the following chat messages and identify scene boundaries within the specified message ranges.");
    parts.push("");

    for (const range of ranges) {
        parts.push(`--- MESSAGE RANGE ${range.start} to ${range.end} ---`);
        for (let i = range.start; i <= range.end && i < allMessages.length; i++) {
            const m = allMessages[i];
            if (!isNarrativeMessage(m)) continue; // Skip non-narrative utility/context messages
            const speaker = m.name || "Unknown";
            const text = (m.mes || "");
            parts.push(`[${i}] ${speaker}: ${text}`);
        }
        parts.push("");
    }

    // Schema reminder + character completeness
    parts.push('');
    parts.push('List actual named active participants, including remote or parallel participants. Do not list reference-only names or a generic narrator label.');
    parts.push('Return JSON only: {"scenes": [{"messageStart": <int>, "messageEnd": <int>, "characters": ["Name1", ...], "hasPlayerRelevantInvolvement": true}]}');

    return parts.join("\n");
}

/**
 * Parse the LLM scene detection response.
 * Uses multi-strategy cascade to handle various output formats.
 * @param {string} response
 * @param {Array<{start: number, end: number}>} ranges - Valid message ranges
 * @param {Set<string>} [blacklistSet] - Optional set of blacklisted names to exclude
 * @returns {Array<{messageStart: number, messageEnd: number, characters: string[]}>}
 */
function parseSceneDetectionResponse(response, ranges, blacklistSet = new Set()) {
    const parsed = extractSceneDetectionJson(response);
    if (!parsed || !parsed.scenes || !Array.isArray(parsed.scenes)) {
        // If JSON extraction failed, try analysis-text fallback
        const fallback = parseSceneDetectionAnalysisText(response, ranges);
        if (fallback && fallback.length > 0) {
            dlog("[RST] Batch scan: Scene detection via analysis-text fallback succeeded");
            return fallback;
        }
        const preview = (response || "").substring(0, 200);
        console.debug("[RST] Batch scan: Scene detection raw response preview:", preview);
        const msg = "[RST] Batch scan: No JSON found in scene detection response.";
        console.error(msg);
        toastr?.error?.("Batch scan: No scene data found in the LLM response.", "RST Batch Scan");
        return [];
    }

    // Validate and constrain scene boundaries to the requested ranges
    const MIN_SCENE_SIZE = 15;
    const validScenes = [];
    for (const scene of parsed.scenes) {
        const start = parseInt(scene.messageStart, 10);
        const end = parseInt(scene.messageEnd, 10);

        if (isNaN(start) || isNaN(end) || start < 0 || end < start) continue;

        // Enforce minimum scene size
        const sceneSize = end - start + 1;
        if (sceneSize < MIN_SCENE_SIZE) continue;

        // Ensure scene falls within at least one valid range
        const inRange = ranges.some((r) => start >= r.start && end <= r.end);
        if (!inRange) continue;

        // Filter EXCLUDED_NAMES + blacklist from characters using normalized keys.
        // Keep original characters reference for downstream {{user}} presence checks.
        const characters = (Array.isArray(scene.characters) ? scene.characters : [])
            .filter((name) => !isNameBlacklisted(name, [...EXCLUDED_NAMES, ...(blacklistSet || [])]));

        validScenes.push({
            messageStart: start,
            messageEnd: end,
            characters,
            hasPlayerRelevantInvolvement: scene.hasPlayerRelevantInvolvement !== false,
        });
    }

    // Sort by messageStart and remove overlaps (keep first occurrence)
    validScenes.sort((a, b) => a.messageStart - b.messageStart);
    const nonOverlapping = [];
    let lastEnd = -1;
    for (const scene of validScenes) {
        if (scene.messageStart > lastEnd) {
            nonOverlapping.push(scene);
            lastEnd = scene.messageEnd;
        }
    }

    return nonOverlapping;
}

/**
 * Multi-strategy JSON extraction for scene detection responses.
 * Strategies: direct -> json fence -> generic fence -> greedy braces -> progressive trim -> truncated repair
 * @param {string} text - Raw LLM response
 * @returns {object|null}
 */
function extractSceneDetectionJson(text) {
    if (!text) return null;
    const clean = text.trim();

    // Strategy 1: Direct JSON parse
    try {
        const parsed = JSON.parse(clean);
        if (parsed && parsed.scenes) return parsed;
    } catch { /* continue */ }

    // Strategy 2: Extract from ```json ... ``` code fence
    const jsonFence = clean.match(/```json\s*([\s\S]*?)```/);
    if (jsonFence) {
        try {
            const parsed = JSON.parse(jsonFence[1].trim());
            if (parsed && parsed.scenes) return parsed;
        } catch { /* continue */ }
    }

    // Strategy 3: Extract from ``` ... ``` generic fence
    const fence = clean.match(/```\s*([\s\S]*?)```/);
    if (fence) {
        try {
            const parsed = JSON.parse(fence[1].trim());
            if (parsed && parsed.scenes) return parsed;
        } catch { /* continue */ }
    }

    // Strategy 4: Greedy regex { ... } extraction
    const braceMatch = clean.match(/\{[\s\S]*\}/);
    if (braceMatch) {
        try {
            const parsed = JSON.parse(braceMatch[0]);
            if (parsed && parsed.scenes) return parsed;
        } catch { /* continue */ }
    }

    // Strategy 5: Progressive trimming from last } backward
    for (let end = clean.lastIndexOf('}'); end > clean.indexOf('{'); end = clean.lastIndexOf('}', end - 1)) {
        const start = clean.indexOf('{');
        if (start >= 0 && end > start) {
            try {
                const parsed = JSON.parse(clean.substring(start, end + 1));
                if (parsed && parsed.scenes) return parsed;
            } catch { continue; }
        }
    }

    // Strategy 6: Truncated JSON repair (starts with { but cut off)
    if (clean.startsWith('{') && !clean.trim().endsWith('}')) {
        try {
            const titleMatch = clean.match(/"sceneTitle"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            const summaryMatch = clean.match(/"sceneSummary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            if (titleMatch || summaryMatch) {
                return { scenes: [] }; // Minimal valid response
            }
        } catch { /* continue */ }
    }

    return null;
}

/**
 * Fallback: parse scene detection data from analysis text format.
 * Handles GLM 4.7 output like:
 *   1. **Scene 1:**
 *      * **Message Range:** 0-18
 *      * **Characters:** Alice, Bob
 *   2. **Scene 2:**
 *      * **Message Range:** 19-35
 *      * **Characters:** Alice, Charlie
 * @param {string} text - Raw LLM response
 * @param {Array<{start: number, end: number}>} ranges - Valid message ranges
 * @returns {Array<{messageStart: number, messageEnd: number, characters: string[]}>}
 */
function parseSceneDetectionAnalysisText(text, ranges) {
    try {
        const scenes = [];
        const MIN_SCENE_SIZE = 15;

        // Match scene blocks: **Scene N:** ... or N. **Scene Title:** ...
        const scenePattern = /(?:\d+\.\s*)?\*{1,2}\s*Scene\s+\d+\s*\*{1,2}\s*:?/gi;
        const segments = text.split(scenePattern);

        // Skip first segment (text before first scene)
        for (let i = 1; i < segments.length; i++) {
            const block = segments[i];

            // Extract message range: * **Message Range:** start-end or * **Messages:** start-end
            const rangeMatch = block.match(/(?:Message Range|Messages)\s*:?\s*(\d+)\s*[-to]+\s*(\d+)/i);
            if (!rangeMatch) continue;

            const start = parseInt(rangeMatch[1], 10);
            const end = parseInt(rangeMatch[2], 10);
            if (isNaN(start) || isNaN(end) || end - start + 1 < MIN_SCENE_SIZE) continue;

            // Extract characters: * **Characters:** Name1, Name2, ...
            const charsMatch = block.match(/(?:Characters|Character(?:s)?)\s*:?\s*([\s\S]*?)(?:\n\s*(?:\d+\.|\*{1,2}|\n)|$)/i);
            const characters = [];
            if (charsMatch) {
                const raw = charsMatch[1].trim();
                // Split by comma or bullet points
                const names = raw.split(/[,•*]+/).map((n) => n.trim().replace(/^["'\*]*|["'\*]*$/g, '')).filter(Boolean);
                for (const name of names) {
                    const clean = name.replace(/\*+/g, '').trim();
                    if (clean && !EXCLUDED_NAMES.has(clean) && !EXCLUDED_NAMES.has(clean.toLowerCase())) {
                        characters.push(clean);
                    }
                }
            }

            if (characters.length > 0) {
                scenes.push({ messageStart: start, messageEnd: end, characters });
            }
        }

        // Sort by messageStart and remove overlaps
        scenes.sort((a, b) => a.messageStart - b.messageStart);
        const nonOverlapping = [];
        let lastEnd = -1;
        for (const scene of scenes) {
            if (scene.messageStart > lastEnd) {
                nonOverlapping.push(scene);
                lastEnd = scene.messageEnd;
            }
        }

        return nonOverlapping;
    } catch (err) {
        console.warn("[RST] Scene detection analysis-text fallback failed:", err.message);
        return [];
    }
}

// ─── Non-Compounding Check ────────────────────────────────

/**
 * Determine which message ranges are not yet covered by existing scenes.
 * @param {Array} existingScenes - Current scene entries
 * @param {number} totalMessages - Total number of chat messages
 * @returns {Array<{start: number, end: number}>} Unprocessed ranges
 */
function getUnprocessedRanges(existingScenes, totalMessages, startIdx = 0) {
    if (existingScenes.length === 0) {
        return [{ start: startIdx, end: totalMessages - 1 }];
    }

    // Collect all covered message indices
    // Messages before startIdx are treated as covered (not visible in context window)
    const covered = new Set();
    for (let i = 0; i < startIdx; i++) {
        covered.add(i);
    }
    for (const scene of existingScenes) {
        if (scene.messageStart !== null && scene.messageEnd !== null) {
            for (let i = scene.messageStart; i <= scene.messageEnd; i++) {
                covered.add(i);
            }
        }
    }

    // Find contiguous unprocessed ranges
    const ranges = [];
    let rangeStart = null;

    for (let i = 0; i < totalMessages; i++) {
        if (!covered.has(i)) {
            if (rangeStart === null) rangeStart = i;
        } else {
            if (rangeStart !== null) {
                // Only add ranges with at least 3 messages
                if (i - rangeStart >= 3) {
                    ranges.push({ start: rangeStart, end: i - 1 });
                }
                rangeStart = null;
            }
        }
    }

    // Handle trailing range
    if (rangeStart !== null && totalMessages - rangeStart >= 3) {
        ranges.push({ start: rangeStart, end: totalMessages - 1 });
    }

    return ranges;
}

// ─── Phase 4: Initial Stat Generation ─────────────────────

/**
 * Generate initial stat values and scene summary for a batch-detected scene.
 * Uses a custom prompt designed for initial stat generation (no "change range" constraints).
 * @param {Array} messages - Scene messages
 * @param {Array} characters - Character profiles (with 0-initialized stats)
 * @param {string} profileName - statUpdateLLM profile
 * @param {object} settings
 * @returns {Promise<{sceneSummary: string, sceneTitle: string, characterUpdates: Array}>}
 */
async function generateInitialStats(messages, characters, profileName, settings) {
    const rstScope3 = captureChatScope();

    const systemPrompt = buildInitialStatSystemPrompt(settings);
    const requestPrompt = buildInitialStatRequestPrompt(messages, characters, settings);

    const maxTokens = settings.batchScan?.initialStatMaxTokens ?? 3000;
    const result = await rstScope3.wait(() => (makeRequest(profileName, systemPrompt, requestPrompt, maxTokens)));
    if (!result) {
        throw new Error("Invalid or missing batch stat response.");
    }

    return parseInitialStatResponse(result, characters, messages);
}

/**
 * Build system prompt for initial stat generation (no change range constraints).
 * @param {object} settings
 * @returns {string}
 */
function buildInitialStatSystemPrompt(settings) {
    return `You are a relationship analysis assistant. Your job is to assess relationship state from a historical scene. Brand-new profiles receive an initial assessment; established profiles must be updated from their supplied CURRENT STATS without resetting unrelated values.

Generate:
1. A concise SCENE SUMMARY (factual, clinical — short paragraph)
2. A SCENE TITLE (short, descriptive name for this scene)
3. For each character, a relationship stat assessment based on their behavior in the scene

# PERSPECTIVE RULE (CRITICAL — DO NOT VIOLATE):
- All stats represent how the DETECTED CHARACTER feels toward {{user}} — NOT the other way around!
- Example: "Alice's platonic.trust = 30%" means Alice trusts {{user}} at 30%, NOT that {{user}} trusts Alice at 30%
- Stats are ALWAYS measured from that character's perspective toward {{user}}
- Commentary should explain why the CHARACTER's feelings toward {{user}} manifested that way

# RELATIONSHIP ATTRACTION TYPES:
- Platonic: A deep, non-romantic desire for connection, characterized by emotional closeness, shared values, and a strong friendship bond.
- Romantic: A longing for emotional intimacy and affectionate connection, accompanied by a desire for commitment or partnership.
- Sexual: A physical and intimate desire driven by attraction to body, features, or presence.

# RELATIONSHIP ELEMENTS:
- Trust: Foundation of any relationship, built on honesty, reliability, and consistency.
- Openness: Willingness to share thoughts, feelings, desires, and vulnerabilities.
- Support: Being there emotionally, mentally, and sometimes physically.
- Affection: Expressing love and care through words, actions, or physical touch.

# STAT RULES:
- Each stat is a percentage from -100% to 100%
- A stat of 0% means neutral/undeveloped
- If the request marks a character UNESTABLISHED, assess initial values from first impressions and early interactions
- If the request supplies CURRENT STATS, those values are the baseline: no change is the default, preserve unrelated stats, and only move values when this scene contains relationship-relevant evidence
- Decreases require direct negative relational evidence; silence, distance, awkwardness, or lack of progress are not regression
- A dynamic title should capture the character's current relationship role/attitude toward {{user}}

RESPONSE FORMAT — return ONLY valid JSON:
{
  "sceneTitle": "Short descriptive title for this scene",
  "sceneSummary": "Concise summary of the scene...",
  "characters": {
    "[CHARACTER_NAME]": {
      "relationshipEvidence": "One factual sentence naming both this character and {{user}} and stating their direct interaction, observation, learning, or decision about {{user}} in this scene; empty string when none",
      "stats": {
        "platonic": { "trust": X, "openness": X, "support": X, "affection": X },
        "romantic": { "trust": X, "openness": X, "support": X, "affection": X },
        "sexual": { "trust": X, "openness": X, "support": X, "affection": X }
      },
      "commentary": {
        "platonic": { "trust": "reason", "openness": "reason", "support": "reason", "affection": "reason" },
        "romantic": { "trust": "reason", "openness": "reason", "support": "reason", "affection": "reason" },
        "sexual": { "trust": "reason", "openness": "reason", "support": "reason", "affection": "reason" }
      },
      "dynamicTitle": "The [Adjective] [Noun]",
      "narrativeSummary": "2-3 sentence current relationship-state assessment"
    }
  }
}`;
}

/**
 * Build request prompt for initial stat generation.
 * @param {Array} messages - Scene messages
 * @param {Array} characters - Character profiles
 * @param {object} settings
 * @returns {string}
 */
function buildInitialStatRequestPrompt(messages, characters, settings) {
    const parts = [];

    parts.push(`SCENE SUMMARY INSTRUCTIONS:\n${settings.sceneSummaryPrompt || ""}`);
    parts.push("");

    // Character list
    const userName = getContext().name1 || "User";
    parts.push(`CHARACTERS IN THIS SCENE (stats represent character → {{user}} perspective):`);
    for (const char of characters) {
        if (isUnestablishedCharacter(char)) {
            parts.push(`- ${char.name} — UNESTABLISHED profile; generate an initial assessment.`);
        } else {
            parts.push(`- ${char.name} — CURRENT STATS (baseline; preserve unless this scene justifies movement):`);
            for (const cat of STAT_CATEGORIES) {
                const values = STAT_NAMES.map((stat) => `${stat}=${char.stats?.[cat]?.[stat] ?? 0}`).join(", ");
                parts.push(`    ${cat}: ${values}`);
            }
        }
    }
    parts.push("");

    // Scene messages
    parts.push(`SCENE MESSAGES ("${userName}" is the user/player, all other named speakers are characters):`);
    messages.forEach((m, i) => {
        const speaker = m.name || "Unknown";
        const text = m.mes || "";
        const isUser = m.is_user ? " [USER]" : "";
        parts.push(`[${i}]${isUser} ${speaker}: ${text}`);
    });

    // Phase 2 already owns character discovery. Phase 4 must never invent or
    // resurrect profiles from mentions/references that were not validated there.
    parts.push('');
    parts.push('Return updates ONLY for the characters listed above. Do not add, infer, or return any other character names.');
    parts.push('');

    // Clean close
    parts.push('Return JSON only.');

    return parts.join("\n");
}

/**
 * Parse the initial stat response.
 * @param {string} response - LLM output
 * @param {Array} characters - Character profiles
 * @returns {{sceneSummary: string, sceneTitle: string, characterUpdates: Array}}
 */
function parseInitialStatResponse(response, characters, messages = []) {
    // Try robust JSON extraction first (handles code fences, truncation)
    const parsed = extractBatchStatJson(response);
    if (!parsed) {
        const preview = (response || "").substring(0, 200);
        const msg = `[RST] Batch scan: Could not parse initial stat response. Preview: "${preview}"`;
        console.warn(msg);
        toastr?.error?.("Batch scan: Could not parse the stat generation response. The LLM may have returned malformed JSON.", "RST Batch Scan");
        throw new Error("Invalid or missing batch stat response.");
    }

    const sceneSummary = parsed.sceneSummary || "";
    const sceneTitle = parsed.sceneTitle || "";
    const characterUpdates = [];

    // Process known characters from input list
    for (const char of characters) {
        const charData = parsed.characters?.[char.name];
        if (!charData || !charData.stats || !hasGroundedRelationshipEvidence(char, charData, messages)) {
            if (charData?.stats) dlog(`[RST] Batch stat update rejected for ${char.name}: relationship evidence was absent or not grounded in this scene.`);
            continue;
        }

        if (!isUnestablishedCharacter(char)) {
            characterUpdates.push(buildEstablishedCharacterUpdate(char, charData, { source: "batch_scan", settings: getSettings() }));
            continue;
        }

        const statsAfter = {};
        for (const cat of STAT_CATEGORIES) {
            statsAfter[cat] = {};
            for (const stat of STAT_NAMES) {
                const val = charData.stats[cat]?.[stat];
                statsAfter[cat][stat] = typeof val === "number" ? Math.max(-100, Math.min(100, val)) : 0;
            }
        }

        characterUpdates.push({
            characterId: char.id,
            characterName: char.name,
            statsBefore: structuredClone(char.stats),
            statsAfter,
            commentary: charData.commentary || {},
            dynamicTitleBefore: "",
            dynamicTitleAfter: charData.dynamicTitle || "",
            narrativeSummary: charData.narrativeSummary || "",
            source: "batch_scan",
            changeCount: countBatchStatChanges(char.stats, statsAfter),
        });
    }


    return { sceneSummary, sceneTitle, characterUpdates };
}

function countBatchStatChanges(before, after) {
    let count = 0;
    for (const cat of STAT_CATEGORIES) for (const stat of STAT_NAMES) {
        if ((before?.[cat]?.[stat] ?? 0) !== (after?.[cat]?.[stat] ?? 0)) count++;
    }
    return count;
}

// ─── JSON Extraction Helper ─────────────────────────────────

/**
 * Strip markdown code fences and attempt to extract JSON from a batch scan LLM response.
 * Handles ```json ... ```, ``` ... ```, and truncated responses.
 * @param {string} text - Raw LLM response
 * @returns {object|null} Parsed JSON or null if extraction failed
 */
function extractBatchStatJson(text) {
    if (!text) return null;
    const clean = text.trim();

    // Strategy 1: Direct JSON parse
    try {
        const parsed = JSON.parse(clean);
        if (parsed && (parsed.sceneSummary || parsed.characters)) return parsed;
    } catch { /* continue */ }

    // Strategy 2: Strip ```json code fence
    const jsonFence = clean.match(/```json\s*([\s\S]*?)```/);
    if (jsonFence) {
        try {
            const parsed = JSON.parse(jsonFence[1].trim());
            if (parsed && (parsed.sceneSummary || parsed.characters)) return parsed;
        } catch { /* continue */ }
    }

    // Strategy 3: Strip generic ``` fence
    const fence = clean.match(/```\s*([\s\S]*?)```/);
    if (fence) {
        try {
            const parsed = JSON.parse(fence[1].trim());
            if (parsed && (parsed.sceneSummary || parsed.characters)) return parsed;
        } catch { /* continue */ }
    }

    // Strategy 4: Greedy regex { ... } extraction
    const braceMatch = clean.match(/\{[\s\S]*\}/);
    if (braceMatch) {
        try {
            const parsed = JSON.parse(braceMatch[0]);
            if (parsed && (parsed.sceneSummary || parsed.characters)) return parsed;
        } catch { /* continue */ }
    }

    // Strategy 5: Progressive trimming from last } backward
    for (let end = clean.lastIndexOf('}'); end > clean.indexOf('{'); end = clean.lastIndexOf('}', end - 1)) {
        const start = clean.indexOf('{');
        if (start >= 0 && end > start) {
            try {
                const parsed = JSON.parse(clean.substring(start, end + 1));
                if (parsed && (parsed.sceneSummary || parsed.characters)) return parsed;
            } catch { continue; }
        }
    }

    // Strategy 6: Truncated JSON repair — close unclosed strings and braces
    if (clean.startsWith('{') && !clean.trim().endsWith('}')) {
        try {
            const repaired = repairBatchTruncatedJson(clean);
            if (repaired) return repaired;
        } catch { /* continue */ }
    }

    // Strategy 7: Analysis-text fallback — parse bullet-point stats format
    try {
        const fallback = parseInitialStatAnalysisText(clean);
        if (fallback) {
            dlog("[RST] Batch stat: analysis-text fallback succeeded");
            return fallback;
        }
    } catch { /* fall through */ }

    return null;
}

/**
 * Fallback: parse initial stat data from analysis text format.
 * Handles GLM 4.7 output like:
 *   1. **Scene Title:** The Confrontation
 *   2. **Scene Summary:** Alice confronts Bob...
 *   3. **Character Stats (Alice -> User):**
 *      * **Platonic:** trust=30, openness=20...
 *      * **Romantic:** trust=10, openness=5...
 *      * **Sexual:** trust=0, openness=0...
 * @param {string} text - Raw LLM response
 * @returns {object|null} Parsed { sceneTitle, sceneSummary, characters } or null
 */
function parseInitialStatAnalysisText(text) {
    // Extract scene title
    let sceneTitle = "";
    const titleMatch = text.match(/(?:Scene Title|Title)\s*:?\s*["']?([^"'\n]+?)["']?(?:\n|$)/i);
    if (titleMatch) sceneTitle = titleMatch[1].trim();

    // Extract scene summary
    let sceneSummary = "";
    const summaryMatch = text.match(/(?:Scene Summary|Summary)\s*:?\s*["']?([^"'\n]+?)["']?(?:\n|$)/i);
    if (summaryMatch) sceneSummary = summaryMatch[1].trim();

    // Also try longer summary text (paragraph after "Scene Summary:" header)
    if (!sceneSummary) {
        const longSummary = text.match(/(?:Scene Summary|Summary)\s*:?\s*([\s\S]*?)(?:\n\s*(?:\d+\.|\*{1,2}|\n)|$)/i);
        if (longSummary) sceneSummary = longSummary[1].trim();
    }

    const characters = {};
    const categories = ['platonic', 'romantic', 'sexual'];
    const statNames = ['trust', 'openness', 'support', 'affection'];

    // Find character stat sections
    // Pattern: **Character Stats (Name -> User):** or **Name's Stats:** or similar
    const charSectionRegex = /(?:\*{1,2}\s*(?:Character Stats|Stats)\s*\(?\s*([^()\->\n]+?)\s*(?:->|–|:))/gi;
    let charMatch;
    while ((charMatch = charSectionRegex.exec(text)) !== null) {
        const charName = charMatch[1].trim();
        if (!charName || charName.toLowerCase() === 'user') continue;

        const sectionStart = charMatch.index;
        // Find next section boundary
        const nextSection = text.slice(sectionStart + 50).search(/(?:\d+\.\s*)?\*{1,2}\s*(?:Character Stats|Stats)\s*\(/i);
        const sectionEnd = nextSection >= 0 ? sectionStart + 50 + nextSection : text.length;
        const section = text.slice(sectionStart, sectionEnd);

        const stats = { platonic: {}, romantic: {}, sexual: {} };
        const commentary = { platonic: {}, romantic: {}, sexual: {} };

        for (const cat of categories) {
            // Match: **Platonic:** trust=30, openness=20...
            const catRegex = new RegExp('\\*{1,2}\\s*' + cat + '\\s*\\*{1,2}\\s*:?\\s*([^\\n]*(?:\\n[^\\*\\n][^\\n]*)*)', 'i');
            const catMatch = section.match(catRegex);
            if (!catMatch) continue;

            const catSection = catMatch[1];
            for (const stat of statNames) {
                // Match: trust=30 or trust:30 or trust=30% or trust:30%
                const statRegex = new RegExp(stat + '\\s*[=:]\\s*(-?\\d+)', 'i');
                const statMatch = catSection.match(statRegex);
                if (statMatch) {
                    const val = parseInt(statMatch[1], 10);
                    stats[cat][stat] = Math.max(-100, Math.min(100, val));
                } else {
                    stats[cat][stat] = 0;
                }
                commentary[cat][stat] = "";
            }
        }

        // Extract dynamic title if present
        let dynamicTitle = "";
        const dtMatch = section.match(/(?:Dynamic Title|Title)\s*:?\s*["']?([^"'\n]+?)["']?(?:\n|$)/i);
        if (dtMatch) dynamicTitle = dtMatch[1].trim();

        // Extract narrative summary if present
        let narrativeSummary = "";
        const nsMatch = section.match(/(?:Narrative Summary|Narrative)\s*:?\s*["']?([^"'\n]+?)["']?(?:\n|$)/i);
        if (nsMatch) narrativeSummary = nsMatch[1].trim();

        characters[charName] = {
            stats,
            commentary,
            dynamicTitle,
            narrativeSummary,
        };
    }

    if (Object.keys(characters).length > 0 || sceneSummary) {
        return { sceneTitle, sceneSummary, characters };
    }

    return null;
}

/**
 * Attempt to repair truncated JSON by balancing braces and closing unclosed strings.
 * Handles responses that are cut off mid-value (no closing brace).
 * @param {string} text - Partial JSON text starting from first {
 * @returns {object|null} Parsed object, or null if repair fails
 */
function repairBatchTruncatedJson(text) {
    // Count braces and track string state to compute what needs closing
    let braceDepth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (escaped) { escaped = false; continue; }
        if (ch === '\\' && inString) { escaped = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (ch === '{') { braceDepth++; }
        if (ch === '}') { braceDepth--; }
    }

    // Determine what to close
    let repaired = text;
    if (inString) {
        // Truncated mid-string — close the string
        repaired += '"';
    }
    // Add closing braces to match open depth
    if (braceDepth > 0) {
        repaired += '}'.repeat(braceDepth);
    }

    try {
        return JSON.parse(repaired);
    } catch {
        // If repair failed, try progressive trim from end
        for (let i = repaired.length - 1; i >= 10; i--) {
            try {
                return JSON.parse(repaired.substring(0, i));
            } catch {
                continue;
            }
        }
        return null;
    }
}
