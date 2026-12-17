/**
 * promptInjector.js — System prompt injection/removal of stat blocks
 * Injects character relationship stats into the ST system prompt using markdown formatting.
 * Also manages passive library reference (lightweight character name directory).
 * injectionFilter pattern adapted from timeline-memory's updateTimelineInjection().
 */
 
import { setExtensionPrompt } from "../../../../../script.js";
import { getSettings, getPresentCharacters } from "../data/storage.js";
import { getCharacterProfile, getAllCharacters, STAT_CATEGORIES, STAT_NAMES, getVisibleStatCategories } from "../data/characters.js";

// ─── Constants ────────────────────────────────────────────

const PROMPT_ID = "rst-stat-block";
const LIBRARY_REF_KEY = "rst-library-reference";

// Legacy duplicate keys are cleared during refresh; inspectors use the live entries.
const PROMPT_PREVIEW_KEY = "rst-stat-block-preview";
const LIBRARY_PREVIEW_KEY = "rst-library-reference-preview";

// ST extension prompt roles
const ROLE_SYSTEM = 0;
const POSITION_IN_CHAT = 1;
const POSITION_IN_PROMPT = 0;

// Connection Manager helper requests are explicit-message requests and do not
// consume SillyTavern's ambient extension prompts. Older RST builds suppressed
// prompt injection page-wide while a helper was in flight, which accidentally
// stripped stats from an unrelated foreground RP generation. Keep this export
// as a compatibility no-op for cached callers; request scoping is no longer
// implemented with global browser state.
export function setRSTInternalGen(_val) {}

// Placement mapping to ST's injection position/depth
// Legacy placement keys map to actual ST prompt positions, not chat depths.
const PLACEMENT_MAP = {
    above_card: 2, // BEFORE_PROMPT
    below_card: 0, // IN_PROMPT
    top: 2,
};

// ─── Main Injection Function ──────────────────────────────

/**
 * Update the injected stat block in the system prompt.
 * Called whenever present characters change or stats are updated.
 */
export function updateInjection() {
    const settings = getSettings();
    // Old preview entries were live prompts, not inspector-only metadata.
    setExtensionPrompt(PROMPT_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
    setExtensionPrompt(LIBRARY_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
    if (!settings.enabled) {
        removeInjection();
        return;
    }
    const content = settings.injection?.injectStats
        ? buildStatBlock(getPresentCharacters(), settings) : "";
    const position = PLACEMENT_MAP[settings.injection?.placement] ?? 2;
    setExtensionPrompt(PROMPT_ID, content, position, 0, false, ROLE_SYSTEM);
    // The optional directory remains useful even when no character is present.
    updatePassiveLibraryRef();
}

/**
 * Remove the injected stat block from the system prompt.
 */
export function removeInjection() {
    setExtensionPrompt(PROMPT_ID, "", 0, 0, false, ROLE_SYSTEM);
    setExtensionPrompt(PROMPT_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
    setExtensionPrompt(LIBRARY_REF_KEY, "", 0, 0, false, ROLE_SYSTEM);
    setExtensionPrompt(LIBRARY_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
}

// ─── Passive Library Reference ────────────────────────────

/**
 * Inject a lightweight passive reference directory (character names only)
 * so the main LLM knows which characters exist without burning tokens on
 * full stat dumps for irrelevant characters. Active stat blocks for
 * present characters already provide full data via buildStatBlock().
 * Pattern adapted from timeline-memory's updateTimelineInjection().
 */
export function updatePassiveLibraryRef() {
    const settings = getSettings();
    if (!settings.enabled || !settings.injection.passiveLibraryRef) {
        setExtensionPrompt(LIBRARY_REF_KEY, "", 0, 0, false, ROLE_SYSTEM);
        setExtensionPrompt(LIBRARY_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
        return;
    }

    const allChars = getAllCharacters();
    if (allChars.length === 0) {
        setExtensionPrompt(LIBRARY_REF_KEY, "", 0, 0, false, ROLE_SYSTEM);
        setExtensionPrompt(LIBRARY_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
        return;
    }

    const block = buildLibraryBlock(allChars);
    if (!block) {
        setExtensionPrompt(LIBRARY_REF_KEY, "", 0, 0, false, ROLE_SYSTEM);
        setExtensionPrompt(LIBRARY_PREVIEW_KEY, "", 0, 0, false, ROLE_SYSTEM);
        return;
    }

    const depth = settings.injection.libraryRefDepth ?? 2;

    // Map role string from settings to ST role number
    const roleMap = { system: 0, user: 1, assistant: 2 };
    const roleStr = settings.injection.libraryRefRole || "system";
    const role = roleMap[roleStr] ?? 0;

    // IN_CHAT position at configurable depth, configurable role, no WI scan.
    // RST helper calls use explicit Connection Manager messages, so foreground
    // prompt injection must remain available while those calls are in flight.
    setExtensionPrompt(LIBRARY_REF_KEY, block, POSITION_IN_CHAT, depth, false, role);

    // Clear the obsolete duplicate entry.
    setExtensionPrompt(LIBRARY_PREVIEW_KEY, "", POSITION_IN_PROMPT, 0, false, ROLE_SYSTEM);
}

/**
 * Build a lightweight passive reference directory with character names only.
 * This is intentionally minimal to avoid burning tokens on full stat dumps
 * for characters not present in the current scene. The LLM can reference
 * any character by name naturally as the conversation evolves.
 * @param {Array} allChars - All character profiles
 * @returns {string}
 */
function buildLibraryBlock(allChars) {
    const parts = [];

    parts.push("--- Relationship Library (Reference) ---");
    parts.push("The following characters have tracked relationship data. The LLM may reference any character by name when relevant to the conversation.");
    parts.push("");

    for (const profile of allChars) {
        if (!profile.name) continue;
        const name = profile.name;
        const desc = (!profile.suppressDescriptionInjection && typeof profile.description === "string" && profile.description)
            ? ` — ${profile.description.substring(0, 120)}`
            : "";
        parts.push(`- ${name}${desc}`);
    }

    parts.push("");
    parts.push("---");
    return parts.join("\n");
}

// ─── Stat Block Builder ───────────────────────────────────

/**
 * Build the stat block text for injection using markdown-friendly dividers.
 * @param {Array<string>} charIds - Present character IDs
 * @param {object} settings
 * @returns {string}
 */
function buildStatBlock(charIds, settings) {
    const blocks = [];

    for (const charId of charIds) {
        const profile = getCharacterProfile(charId);
        if (!profile) continue;

        const block = buildCharacterBlock(profile, settings);
        if (block) blocks.push(block);
    }

    if (blocks.length === 0) return "";

    const header = "--- Relationship Stats ---";
    const footer = "---";

    return `${header}\n\n${blocks.join("\n\n")}\n\n${footer}`;
}

/**
 * Build a single character's stat block for injection using markdown format.
 * Markdown structure (# headers, ### subheaders) is always present regardless of settings.
 * Content inside varies by format and injectProfile settings.
 * @param {object} profile
 * @param {object} settings
 * @returns {string}
 */
export function buildCharacterBlock(profile, settings) {
    const parts = [];

    // ── Header (always markdown) ──────────────────────────
    parts.push(`# Relationship Stats: ${profile.name} → {{user}}`);
    parts.push("");

    // ── Optional profile injection ────────────────────────
    // Per-character opt-out (eyeball toggle): Description and Notes can each be
    // independently hidden from the main AI, avoiding redundancy with an ST
    // character card whose personality is already in context.
    if (settings.injection.injectProfile) {
        const showDesc = profile.description && !profile.suppressDescriptionInjection;
        const showNotes = profile.notes && !profile.suppressNotesInjection;
        if (showDesc) {
            parts.push(`- **Description:** ${profile.description}`);
        }
        if (showNotes) {
            parts.push(`- **Notes:** ${profile.notes}`);
        }
        if (showDesc || showNotes) {
            parts.push("");
        }
    }

    // ── Stats (always markdown subheaders) ────────────────
    const format = settings.injection.format || "stats_and_narrative";

    // Get latest commentary from the most recent updateLog entry (if any).
    // NOTE: addUpdateLogEntry uses unshift(), so the NEWEST entry is at index 0,
    // not at the end. Reading the end was the stale-commentary bug.
    const latestLog = profile.updateLog && profile.updateLog.length > 0
        ? profile.updateLog[0]
        : null;
    const commentary = latestLog?.commentary || {};

    const visibleCategories = getVisibleStatCategories(profile);
    for (const cat of visibleCategories) {
        const catTitle = cat.charAt(0).toUpperCase() + cat.slice(1);
        const stats = profile.stats[cat] || {};
        const catCommentary = commentary[cat] || {};

        parts.push(`### ${catTitle}`);

        for (const stat of STAT_NAMES) {
            const val = stats[stat] ?? 0;
            const sign = val >= 0 ? "+" : "";
            const displayVal = `${sign}${val}%`;

            // Capitalize stat name for display
            const statLabel = stat.charAt(0).toUpperCase() + stat.slice(1);

            // Commentary available only when format is stats_and_narrative
            const comm = catCommentary[stat];
            if (format === "stats_and_narrative" && comm) {
                parts.push(`- ${statLabel}: ${displayVal} — ${comm}`);
            } else {
                parts.push(`- ${statLabel}: ${displayVal}`);
            }
        }

        parts.push("");
    }

    // ── Narrative title (only when format includes it) ─────
    if (format === "stats_and_narrative" && profile.dynamicTitle) {
        parts.push(`- **Dynamic Title:** ${profile.dynamicTitle}`);
    }

    // IMPORTANT PROMPT BOUNDARY:
    // `narrativeSummary` is deliberately NOT emitted here. Older RST versions
    // generated this field as an ongoing directional relationship assessment, so even
    // after the deterministic Trajectory badge was removed from prompt-facing
    // code, persisted summaries could continue injecting trajectory-equivalent
    // prose under the friendlier "Narrative Summary" label. Keep the summary
    // available to RST's internal stat/lock reasoning and Character Library, but
    // never put it into the main RP prompt or lookup-tool payload.
    // Relationship milestones and temporary relationship statuses are RST-internal
    // analysis state. They intentionally remain available to stat updates/backfills/
    // lifecycle scans, but MUST NOT be injected into SillyTavern's roleplay prompt.
    // Their behavioral meaning is already reflected through approved stats,
    // narrative summary, commentary, and ordinary story context; injecting these
    // internal trackers would add redundant tokens and can over-steer the main model.

    return parts.join("\n").trim();
}
