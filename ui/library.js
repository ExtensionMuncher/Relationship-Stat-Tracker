import { captureChatScope } from "../lib/chatScope.js";
import { buildIdentityRegistry } from "../lib/nameIdentity.js";
/**
 * library.js — Character Library tab: list, display, wand, logs
 * Renders the character library with full stat display, update logs, and profile generation
 * v2: search, filter chips, sort, folder organization, profile picture upload + crop
 */

import { getPresentCharacters, getSettings } from "../data/storage.js";
import { getContext } from "../../../../extensions.js";
import {
    getAllCharacters,
    getCharacterProfile,
    getInitials,
    createCharacter,
    deleteCharacter,
    updateCharacterProfile,
    updateCharacterStats,
    addUpdateLogEntry,
    cloneStats,
    createBlankStats,
    removeUpdateLogEntry,
    removeUpdateLogEntryByTimestamp,
    exportCharacters,
    importCharacters,
    getMostRecentTimestamp,
    getFolders,
    saveFolders,
    createFolder,
    renameFolder,
    deleteFolderAndEject,
    moveCharToFolder,
    getCharactersInFolder,
    getUnfiledCharacters,
    STAT_CATEGORIES,
    STAT_NAMES,
    createBlankStatCategoryVisibility,
    ensureStatCategoryVisibility,
    isStatCategoryVisible,
} from "../data/characters.js";
import { generateProfile } from "../llm/profileGen.js";
import { formatTimeAgo } from "../data/scenes.js";
import { deriveRelationshipTrajectory } from "../data/trajectory.js";
import { getRelationshipConditionDefinition, RELATIONSHIP_CONDITION_CATALOG } from "../data/conditions.js";
import { Popup, POPUP_RESULT, POPUP_TYPE } from "../../../../../scripts/popup.js";
import { showPanelLoading, hidePanelLoading } from "./panel.js";

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

// ─── State ────────────────────────────────────────────────

let selectedCharId = null;

/** @type {Set<string>} Set of character IDs selected for bulk operations */
const selectedCharIds = new Set();

/** Current active filter: 'all' | 'present' | 'absent' | 'no-stats' */
let activeFilter = "all";

/** Current search query string */
let searchQuery = "";

/** Current sort mode: 'az' | 'za' | 'present-first' | 'recent' */
let sortMode = "az";

/** Set of folder IDs that are currently collapsed */
const collapsedFolders = new Set();

/** Reference to the currently open context menu element */
let activeCtxMenu = null;

/** Reference to the currently open folder picker element */
let activeFolderPicker = null;

// ─── Main Render ──────────────────────────────────────────

/**
 * Render the full Character Library tab.
 * @param {jQuery} $pane
 */
export function renderLibraryTab($pane) {
    // The rendered checkboxes start unchecked, so their backing selection must
    // start empty as well. Keeping this Set across a rerender/chat switch made
    // invisible stale IDs participate in the next bulk deletion.
    selectedCharIds.clear();
    $pane.empty();

    // Action buttons
    const $btnRow = $(`
        <div class="rst-btn-row" style="margin-bottom:12px">
            <button class="rst-btn" id="rst-new-char">+ New character</button>
            <button class="rst-btn" id="rst-new-folder">+ New folder</button>
            <button class="rst-btn" id="rst-import-chars">Import</button>
            <button class="rst-btn" id="rst-export-chars">Export</button>
        </div>
    `);

    $btnRow.find("#rst-new-char").on("click", () => showNewCharacterDialog($pane));
    $btnRow.find("#rst-new-folder").on("click", () => showNewFolderDialog($pane));
    $btnRow.find("#rst-export-chars").on("click", () => downloadExport());
    $btnRow.find("#rst-import-chars").on("click", () => triggerImport());

    $pane.append($btnRow);

    // Bulk action toolbar
    const chars = getAllCharacters();
    if (selectedCharId && !chars.some((character) => character.id === selectedCharId)) {
        selectedCharId = null;
    }
    if (chars.length > 0) {
        const $bulkToolbar = $(`
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;padding:6px 4px;border:0.5px solid var(--rst-border);border-radius:6px;background:var(--rst-bg-secondary, rgba(0,0,0,0.05))">
                <label style="display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer">
                    <input type="checkbox" id="rst-select-all-chars" style="margin:0">
                    Select all
                </label>
                <button id="rst-delete-selected-chars" class="rst-btn-danger" style="font-size:11px;padding:3px 10px;opacity:0.5;pointer-events:none" disabled>Delete selected (0)</button>
            </div>
        `);

        $bulkToolbar.find("#rst-select-all-chars").on("change", function () {
            const checked = $(this).prop("checked");
            $pane.find(".rst-char-select:visible").prop("checked", checked).trigger("change");
        });

        $bulkToolbar.find("#rst-delete-selected-chars").on("click", async function () {
    const rstScope1 = captureChatScope();

            const count = selectedCharIds.size;
            if (count === 0) return;
            const confirmed = await rstScope1.wait(() => (Popup.show.confirm(
                "Delete Characters",
                `Delete ${count} selected character${count > 1 ? "s" : ""}? This cannot be undone.`
            )));
            if (!confirmed) return;
            const deletedIds = new Set(selectedCharIds);
            for (const charId of deletedIds) {
                deleteCharacter(charId);
            }
            selectedCharIds.clear();
            if (selectedCharId && deletedIds.has(selectedCharId)) {
                selectedCharId = null;
            }
            toastr?.info?.(`${count} character${count > 1 ? "s" : ""} deleted.`);
            renderLibraryTab($pane);
        });

        $pane.append($bulkToolbar);
    }

    // Search bar
    const $searchBar = $(`
        <div class="rst-search-bar">
            <i class="fa-solid fa-search" style="font-size:15px;color:var(--rst-text-muted)" aria-hidden="true"></i>
            <input type="text" id="rst-lib-search" placeholder="Search characters..." value="${searchQuery.replace(/"/g, '"')}">
            <i class="fa-solid fa-xmark rst-search-clear" id="rst-search-clear" style="display:${searchQuery ? '' : 'none'}" title="Clear search"></i>
        </div>
    `);

    const $searchInput = $searchBar.find("#rst-lib-search");
    $searchInput.on("input", function () {
        searchQuery = $(this).val();
        $("#rst-search-clear").toggle(searchQuery.length > 0);
        reRenderCharacterList($pane);
    });

    $searchBar.find("#rst-search-clear").on("click", function () {
        searchQuery = "";
        $searchInput.val("");
        $(this).hide();
        reRenderCharacterList($pane);
        $searchInput.focus();
    });

    $pane.append($searchBar);

    // Filter row + Sort
    const filters = [
        { id: "all", label: "All" },
        { id: "present", label: "Present" },
        { id: "absent", label: "Not present" },
        { id: "no-stats", label: "No stats yet" },
    ];

    const $filterRow = $(`<div class="rst-filter-row"></div>`);
    $filterRow.append('<span style="font-size:11px;color:var(--rst-text-muted);align-self:center">Filter:</span>');

    for (const f of filters) {
        const $chip = $(`<button class="rst-filter-chip${activeFilter === f.id ? " on" : ""}" data-filter="${f.id}">${f.label}</button>`);
        $chip.on("click", function () {
            activeFilter = f.id;
            $filterRow.find(".rst-filter-chip").removeClass("on");
            $(this).addClass("on");
            reRenderCharacterList($pane);
        });
        $filterRow.append($chip);
    }

    // Sort dropdown
    $filterRow.append('<span style="margin-left:auto;font-size:11px;color:var(--rst-text-muted)">Sort:</span>');
    const sortOptions = [
        { id: "az", label: "A → Z" },
        { id: "za", label: "Z → A" },
        { id: "present-first", label: "Present first" },
        { id: "recent", label: "Recently updated" },
    ];

    const $sortSelect = $(`<select id="rst-lib-sort" style="width:130px;font-size:12px;padding:3px 8px"></select>`);
    for (const opt of sortOptions) {
        $sortSelect.append(`<option value="${opt.id}"${sortMode === opt.id ? " selected" : ""}>${opt.label}</option>`);
    }
    $sortSelect.on("change", function () {
        sortMode = $(this).val();
        reRenderCharacterList($pane);
    });
    $filterRow.append($sortSelect);

    $pane.append($filterRow);

    // Character list with folders
    const $listArea = $('<div id="rst-lib-list"></div>');
    $pane.append($listArea);

    renderCharacterList($listArea);

    // Hidden wraps for inline panels
    $pane.append('<div id="rst-wand-wrap" style="display:none;margin-top:8px"></div>');
    $pane.append('<div id="rst-log-wrap" style="display:none;margin-top:4px"></div>');
    $pane.append('<div id="rst-newchar-wrap" style="display:none;margin-top:8px"></div>');

    // Hidden file input for avatar upload
    $pane.append('<input type="file" id="rst-avatar-upload" accept="image/*" style="display:none">');
}

/**
 * Re-render just the character list, preserving card state.
 */
function reRenderCharacterList($pane) {
    selectedCharIds.clear();
    updateBulkToolbar($pane);
    const $listArea = $pane.find("#rst-lib-list");
    renderCharacterList($listArea);
}

/**
 * Select a specific character by ID.
 */
export function selectCharacter(charId) {
    selectedCharId = charId;

    // If the character lives inside a folder, make sure that folder is open —
    // otherwise the selected chip and its profile card render inside a collapsed
    // folder body and stay invisible. (Folders are collapsed by default.)
    const _selProfile = getCharacterProfile(charId);
    if (_selProfile && _selProfile.folderId) {
        collapsedFolders.add(_selProfile.folderId + '_open');
    }

    const $pane = $("#rst-p-lib");
    reRenderCharacterList($pane);

    // Scroll the now-visible character card into view.
    setTimeout(() => {
        const $sel = $pane.find(".rst-chip.on").first();
        if ($sel.length && $sel[0].scrollIntoView) {
            $sel[0].scrollIntoView({ behavior: "smooth", block: "center" });
        }
    }, 60);
}

// ─── Filter/Sort Pipeline ─────────────────────────────────

function getFilteredSortedChars() {
    const chars = getAllCharacters();
    const presentIds = getPresentCharacters();

    let filtered = chars;
    if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        filtered = filtered.filter((c) => c.name.toLowerCase().includes(q));
    }

    if (activeFilter === "present") {
        filtered = filtered.filter((c) => presentIds.includes(c.id));
    } else if (activeFilter === "absent") {
        filtered = filtered.filter((c) => !presentIds.includes(c.id));
    } else if (activeFilter === "no-stats") {
        filtered = filtered.filter((c) => {
            for (const cat of STAT_CATEGORIES) {
                for (const stat of STAT_NAMES) {
                    if (c.stats[cat][stat] !== 0) return false;
                }
            }
            return true;
        });
    }

    if (sortMode === "az") {
        filtered.sort((a, b) => a.name.localeCompare(b.name));
    } else if (sortMode === "za") {
        filtered.sort((a, b) => b.name.localeCompare(a.name));
    } else if (sortMode === "present-first") {
        filtered.sort((a, b) => {
            const aPres = presentIds.includes(a.id) ? 0 : 1;
            const bPres = presentIds.includes(b.id) ? 0 : 1;
            if (aPres !== bPres) return aPres - bPres;
            return a.name.localeCompare(b.name);
        });
    } else if (sortMode === "recent") {
        filtered.sort((a, b) => {
            const aTs = getMostRecentTimestamp(a);
            const bTs = getMostRecentTimestamp(b);
            return bTs - aTs;
        });
    }

    return filtered;
}

// ─── Character List (Folders + Unfiled) ───────────────────

function renderCharacterList($container) {
    $container.empty();

    const filteredChars = getFilteredSortedChars();
    const folders = getFolders();
    const presentIds = getPresentCharacters();

    for (const folder of folders) {
        const folderChars = filteredChars.filter((c) => c.folderId === folder.id);
        const isOpen = collapsedFolders.has(folder.id + '_open');
        const count = folderChars.length;

        if (count === 0 && (searchQuery.trim() || activeFilter !== "all")) continue;

        const $folder = $(`<div class="rst-folder${isOpen ? " open" : ""}" data-folder-id="${escapeHtml(folder.id)}"></div>`);

        const $header = $(`
            <div class="rst-folder-hdr">
                <i class="fa-solid fa-folder" style="font-size:15px;color:var(--rst-accent)" aria-hidden="true"></i>
                <span style="font-weight:500">${escapeHtml(folder.name)}</span>
                <span class="rst-folder-count">${count} character${count !== 1 ? "s" : ""}</span>
                <i class="fa-solid fa-ellipsis-vertical rst-folder-menu-btn" title="Folder options"></i>
                <i class="fa-solid fa-chevron-down rst-folder-chevron"></i>
            </div>
        `);

        $header.on("click", function (e) {
            if ($(e.target).closest(".rst-folder-menu-btn").length) return;
            const folderId = $folder.data("folder-id");
            if (collapsedFolders.has(folderId + '_open')) {
                collapsedFolders.delete(folderId + '_open');
                $folder.removeClass("open");
            } else {
                collapsedFolders.add(folderId + '_open');
                $folder.addClass("open");
            }
        });

        $header.find(".rst-folder-menu-btn").on("click", function (e) {
            e.stopPropagation();
            showFolderContextMenu(e, folder);
        });
                const $body = $(`<div class="rst-folder-body"></div>`);

        for (const char of folderChars) {
            const $chipWrap = buildCharChip(char, presentIds);
            $body.append($chipWrap);
        }

        $folder.append($header);
        $folder.append($body);
        $container.append($folder);
    }

    const unfiledChars = filteredChars.filter((c) => !c.folderId);
    if (unfiledChars.length > 0 || (searchQuery.trim() === "" && activeFilter === "all")) {
        if (folders.length > 0 && unfiledChars.length > 0) {
            $container.append('<div style="font-size:11px;color:var(--rst-text-muted);padding:8px 0 4px;text-transform:uppercase;letter-spacing:0.05em">Unfiled</div>');
        }

        for (const char of unfiledChars) {
            const $chipWrap = buildCharChip(char, presentIds, true);
            $container.append($chipWrap);
        }
    }

    if (filteredChars.length === 0) {
        $container.append('<div style="font-size:12px;color:var(--rst-text-muted);padding:20px 0;text-align:center">No characters found.</div>');
    }
}

// ─── Character Chip Builder ────────────────────────────────

function buildCharChip(char, presentIds, isUnfiled = false) {
    const initials = getInitials(char.name);
    const isPresent = presentIds.includes(char.id);
    const isSelected = char.id === selectedCharId;
    const safeId = escapeHtml(char.id);

    const $wrap = $(`<div class="rst-chip-wrap"></div>`);

    let avContent = escapeHtml(initials);
    if (char.avatar) {
        avContent = `<img src="${escapeHtml(char.avatar)}" alt="">`;
    }

    const $chip = $(`
        <div class="rst-chip${isSelected ? " on" : ""}${isUnfiled ? " rst-chip-unfiled" : ""}">
            <input type="checkbox" class="rst-char-select" data-char-id="${safeId}" style="margin:0;cursor:pointer;flex-shrink:0" title="Select this character">
            <div class="rst-av">${avContent}</div>
            <div style="min-width:0;flex:1">
                <div style="font-weight:500">${escapeHtml(char.name)}</div>
                <div style="font-size:11px;color:var(--rst-text-muted)">${isPresent ? '<span class="rst-badge-present">present</span>' : '<span class="rst-badge-absent">not present</span>'}</div>
            </div>
            ${isPresent ? '<div class="rst-dot" style="margin-left:auto"></div>' : ""}
        </div>
    `);

    const $cardWrap = $(`<div class="rst-card-wrap" style="display:${isSelected ? "block" : "none"}"></div>`);

    const $checkbox = $chip.find(".rst-char-select");
    $checkbox.on("change", function () {
        const checked = $(this).prop("checked");
        const charId = $(this).data("char-id");
        if (checked) {
            selectedCharIds.add(charId);
        } else {
            selectedCharIds.delete(charId);
        }
        const $pane = $("#rst-p-lib");
        updateBulkToolbar($pane);
    });

    $chip.on("click", (e) => {
        if ($(e.target).is("input[type=checkbox]")) return;

        if (selectedCharId === char.id) {
            selectedCharId = null;
            $chip.removeClass("on");
            $cardWrap.slideUp(200);
            return;
        }

        const $pane = $("#rst-p-lib");
        $pane.find(".rst-chip.on").removeClass("on");
        $pane.find(".rst-card-wrap:visible").slideUp(200);

        selectedCharId = char.id;
        $chip.addClass("on");

        if ($cardWrap.is(":empty")) {
            const profile = getCharacterProfile(char.id);
            if (profile) {
                renderCharacterCard($cardWrap, profile);
            }
        }

        $cardWrap.slideDown(200);
    });

    // Right-click context menu
    $chip.on("contextmenu", function (e) {
        e.preventDefault();
        if (selectedCharId !== char.id) {
            const $pane = $("#rst-p-lib");
            $pane.find(".rst-chip.on").removeClass("on");
            $pane.find(".rst-card-wrap:visible").slideUp(200);
            selectedCharId = char.id;
            $chip.addClass("on");
            if ($cardWrap.is(":empty")) {
                const profile = getCharacterProfile(char.id);
                if (profile) {
                    renderCharacterCard($cardWrap, profile);
                }
            }
            $cardWrap.slideDown(200);
        }
        showCharContextMenu(e, char);
    });

    $wrap.append($chip);
    $wrap.append($cardWrap);

    if (isSelected) {
        const profile = getCharacterProfile(char.id);
        if (profile) {
            renderCharacterCard($cardWrap, profile);
        }
    }

    return $wrap;
}

// ─── Update Bulk Toolbar ──────────────────────────────────

function updateBulkToolbar($pane) {
    const $toolbar = $pane.find("#rst-delete-selected-chars");
    if ($toolbar.length === 0) return;
    const count = selectedCharIds.size;
    $toolbar.text(`Delete selected (${count})`);
    if (count > 0) {
        $toolbar.prop("disabled", false).css({ opacity: 1, pointerEvents: "auto" });
    } else {
        $toolbar.prop("disabled", true).css({ opacity: 0.5, pointerEvents: "none" });
    }

    const totalCheckboxes = $pane.find(".rst-char-select:visible").length;
    const checkedCheckboxes = $pane.find(".rst-char-select:visible:checked").length;
    const $selectAll = $pane.find("#rst-select-all-chars");
    if ($selectAll.length) {
        $selectAll.prop("checked", totalCheckboxes > 0 && checkedCheckboxes === totalCheckboxes);
    }
}

// ─── Character Display Card ───────────────────────────────

function renderCharacterCard($pane, profile) {
    const initials = getInitials(profile.name);
    const $card = $(`<div class="rst-card"></div>`);

    const folders = getFolders();
    const folder = folders.find((f) => f.id === profile.folderId);
    const folderName = folder ? folder.name : null;
    const hasAvatar = !!profile.avatar;
    ensureStatCategoryVisibility(profile);
    const descHidden = !!profile.suppressDescriptionInjection;
    const notesHidden = !!profile.suppressNotesInjection;
    const hiddenStatCats = STAT_CATEGORIES.filter((cat) => !isStatCategoryVisible(profile, cat));
    const anyVisibilityHidden = descHidden || notesHidden || hiddenStatCats.length > 0;
    const allVisibilityHidden = descHidden && notesHidden && hiddenStatCats.length === STAT_CATEGORIES.length;
    const eyeBtnClass = allVisibilityHidden ? "eye-off" : (anyVisibilityHidden ? "eye-partial" : "");
    const eyeIcon = allVisibilityHidden ? "fa-eye-slash" : "fa-eye";
    const eyeTitle = anyVisibilityHidden
        ? `Some fields hidden from prompts/LLM updates: ${[descHidden ? "Personality" : "", notesHidden ? "Notes" : "", ...hiddenStatCats.map(c => c.charAt(0).toUpperCase() + c.slice(1) + " stats")].filter(Boolean).join(", ")}`
        : "All RST fields visible to prompts/LLM updates";

    let avContent = `<span>${escapeHtml(initials)}</span>`;
    if (hasAvatar) {
        avContent = `<img src="${escapeHtml(profile.avatar)}" alt=""><span>${escapeHtml(initials)}</span>`;
    }

    const $header = $(`
        <div style="margin-bottom:12px">
        <div style="display:flex;align-items:center;gap:10px">
            <div style="display:flex;flex-direction:column;align-items:center;gap:4px">
                <div class="rst-av-lg" id="rst-av-lg-${profile.id}" title="Click to upload photo">
                    ${avContent}
                    <div class="rst-av-overlay">
                        <i class="fa-solid fa-camera" style="font-size:18px;color:#fff"></i>
                    </div>
                </div>
                <div class="rst-upload-hint">
                    ${hasAvatar
                        ? '<span class="rst-upload-link" style="cursor:pointer">change</span> · <span class="rst-remove-pic-link" style="cursor:pointer;color:var(--rst-danger)">remove</span>'
                        : 'click to upload'
                    }
                </div>
            </div>
            <div style="flex:1;min-width:0">
                <input type="text" class="rst-char-name" value="${escapeHtml(profile.name)}"
                    style="font-size:15px;font-weight:500;width:100%;padding:2px 4px">
                <div style="font-size:11px;color:var(--rst-text-muted);margin-top:2px">
                    ${folderName
                        ? `<span class="rst-folder-label" id="rst-folder-label-${profile.id}" title="Click to change folder"><i class="fa-solid fa-folder"></i> ${escapeHtml(folderName)}</span>`
                        : `<span class="rst-folder-label" id="rst-folder-label-${profile.id}" style="color:var(--rst-text-muted)" title="Click to add to folder"><i class="fa-solid fa-folder"></i> Unfiled</span>`
                    }
                </div>
            </div>
            </div>
            <div class="rst-char-actions" style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;margin-top:10px">
                <button class="rst-icon-btn rst-eye-btn ${eyeBtnClass}" title="${eyeTitle.replace(/"/g, '&quot;')}"><i class="fa-solid ${eyeIcon}"></i></button>
                <button class="rst-icon-btn rst-wand-btn" title="Generate profile"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
                <button class="rst-icon-btn rst-edit-btn" title="Edit stats"><i class="fa-solid fa-pen"></i></button>
                <button class="rst-icon-btn rst-log-btn" title="Update log"><i class="fa-solid fa-clock-rotate-left"></i></button>
                <button class="rst-icon-btn rst-delete-btn" style="color:var(--rst-danger)" title="Delete character"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </div>
        </div>
    `);

    $header.find(".rst-av-lg").on("click", function () {
        triggerAvatarUpload(profile);
    });

    $header.find(".rst-upload-link").on("click", function (e) {
        e.stopPropagation();
        triggerAvatarUpload(profile);
    });

    $header.find(".rst-remove-pic-link").on("click", async function (e) {
    const rstScope2 = captureChatScope();

        e.stopPropagation();
        await rstScope2.wait(() => (removeProfilePicture(profile)));
    });

    const $folderLabel = $header.find(`#rst-folder-label-${profile.id}`);
    if ($folderLabel.length) {
        $folderLabel.on("click", function (e) {
            e.stopPropagation();
            showFolderPicker($(this), profile);
        });
    }

    $header.find(".rst-eye-btn").on("click", () => showInjectionVisibilityModal(profile));
    $header.find(".rst-wand-btn").on("click", () => showWandModal(profile));
    $header.find(".rst-edit-btn").on("click", () => showEditStatsModal(profile));
    $header.find(".rst-log-btn").on("click", () => toggleLogPanel(profile));
    $header.find(".rst-delete-btn").on("click", () => confirmDeleteCharacter(profile));

    const $nameInput = $header.find(".rst-char-name");
    $nameInput.on("change", function () {
        const newName = $(this).val().trim();
        if (newName && newName !== profile.name) {
            updateCharacterProfile(profile.id, { name: newName });
            profile.name = newName;
            const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
        } else if (!newName) {
            $(this).val(profile.name);
        }
    });

    $card.append($header);

    // Name aliases
    const aliasesStr = (profile.nameAliases && Array.isArray(profile.nameAliases))
        ? profile.nameAliases.join(", ")
        : "";
    const $aliasesRow = $(`
        <div style="margin-bottom:8px">
            <div class="rst-lbl" style="margin-bottom:2px">Name aliases</div>
            <div style="font-size:11px;color:var(--rst-text-muted);margin-bottom:4px;line-height:1.4">
                Alternative names this character is known by (comma-separated). Used by sidecar detection
                to match LLM output (e.g. "Doe") against your library entry (e.g. "John Doe").
            </div>
            <input type="text" class="rst-char-aliases" value="${escapeHtml(aliasesStr)}"
                style="width:100%;padding:4px 6px;font-size:12px;background:transparent;color:inherit"
                placeholder="e.g. Mr. Doe, John">
        </div>
    `);
    const $aliasesInput = $aliasesRow.find(".rst-char-aliases");
    $aliasesInput.on("change", function () {
        const raw = $(this).val();
        const aliases = raw.split(",").map((s) => s.trim()).filter(Boolean);
        updateCharacterProfile(profile.id, { nameAliases: aliases });
        profile.nameAliases = aliases;
        const registry = buildIdentityRegistry(getAllCharacters());
        const collisions = aliases.filter(alias => registry.lookup(alias).status === "ambiguous");
        if (collisions.length) {
            toastr?.warning?.(`Aliases saved. ${collisions.length} shared identity form(s) cannot independently authorize Sidecar transitions.`, "RST Identity");
        } else {
            toastr?.success?.(`Aliases saved for ${profile.name}.`);
        }
    });
    $card.append($aliasesRow);

    // Profile textareas
    $card.append(`
        <div style="display:flex;align-items:baseline;gap:6px">
            <div class="rst-lbl">Personality</div>
            <i class="editor_maximize fa-solid fa-maximize right_menu_button" data-for="rst-lib-personality-${profile.id}" title="Expand the editor" style="margin-left:auto;display:inline-block;font-size:14px;vertical-align:middle;opacity:0.85;filter:grayscale(1);cursor:pointer;transition:all var(--animation-duration-2x,0.3s) ease-in-out"></i>
        </div>
    `);
    const $desc = $(`<textarea id="rst-lib-personality-${profile.id}" rows="2" style="margin-bottom:8px">${escapeHtml(profile.description || "")}</textarea>`);
    $card.append($desc);
    $card.append(`
        <div style="display:flex;align-items:baseline;gap:6px;margin-top:8px">
            <div class="rst-lbl">Character Notes</div>
            <i class="editor_maximize fa-solid fa-maximize right_menu_button" data-for="rst-lib-notes-${profile.id}" title="Expand the editor" style="margin-left:auto;display:inline-block;font-size:14px;vertical-align:middle;opacity:0.85;filter:grayscale(1);cursor:pointer;transition:all var(--animation-duration-2x,0.3s) ease-in-out"></i>
        </div>
    `);
    const $notes = $(`<textarea id="rst-lib-notes-${profile.id}" rows="2">${escapeHtml(profile.notes || "")}</textarea>`);

    $desc.on("change", function () {
        updateCharacterProfile(profile.id, { description: $(this).val() });
    });
    $notes.on("change", function () {
        updateCharacterProfile(profile.id, { notes: $(this).val() });
    });

    $card.append($notes);

    // Explicit Save button for the profile text — saves Personality + Notes on
    // demand so the user never has to wonder whether blur-save fired.
    const $profileSave = $(`<button class="rst-btn" style="margin-top:8px"><i class="fa-solid fa-floppy-disk"></i> Save profile</button>`);
    $profileSave.on("click", function () {
        updateCharacterProfile(profile.id, {
            description: $desc.val(),
            notes: $notes.val(),
        });
        profile.description = $desc.val();
        profile.notes = $notes.val();
        toastr?.success?.(`Profile saved for ${profile.name}.`);
    });
    $card.append($profileSave);
    $card.append('<hr class="rst-div">');

    // ── Dossier: current dynamic (title + narrative) sits ABOVE the matrix ──
    if (profile.dynamicTitle || profile.narrativeSummary) {
        $card.append('<div class="rst-d-section-lbl">Current dynamic</div>');
        if (profile.dynamicTitle) {
            $card.append(`<div class="rst-d-title">${escapeHtml(profile.dynamicTitle)}</div>`);
        }
        if (profile.narrativeSummary) {
            $card.append(`<div class="rst-d-narr">${escapeHtml(profile.narrativeSummary)}</div>`);
        }
    }

    // ── Read-only trajectory, derived from the character's own update log ──
    const trajectory = deriveRelationshipTrajectory(profile);
    const $trajectory = $('<div class="rst-trajectory-row"></div>');
    $trajectory.append('<span class="rst-trajectory-label">Trajectory</span>');
    const $trajectoryBadge = $('<span class="rst-trajectory-badge"></span>')
        .text(trajectory.label)
        .attr('title', trajectory.explanation)
        .attr('data-trajectory', trajectory.key);
    $trajectory.append($trajectoryBadge);
    $card.append($trajectory);

    const activeConditions = Array.isArray(profile.relationshipConditions) ? profile.relationshipConditions : [];
    if (activeConditions.length) {
        const $conditionWrap = $('<div class="rst-condition-wrap"></div>');
        for (const condition of activeConditions) {
            const def = getRelationshipConditionDefinition(condition.type);
            if (!def) continue;
            const $badge = $('<button type="button" class="rst-condition-badge"></button>')
                .attr('title', `Temporary condition: ${def.label}`)
                .append($(`<i class="fa-solid ${def.icon}"></i>`))
                .append($('<span></span>').text(def.label));
            $badge.on('click', () => showRelationshipConditionDetail(profile, condition));
            $conditionWrap.append($badge);
        }
        $card.append($conditionWrap);
    }

    const milestones = Array.isArray(profile.relationshipMilestones) ? profile.relationshipMilestones : [];
    if (milestones.length) {
        const $details = $('<details class="rst-milestones"></details>');
        $details.append($('<summary></summary>').text(`Relationship milestones (${milestones.length})`));
        const $list = $('<div class="rst-milestone-list"></div>');
        const indexedMilestones = milestones.map((milestone, originalIndex) => ({ milestone, originalIndex })).reverse();
        const configuredPageSize = Number.parseInt(getSettings()?.milestonesPerPage, 10);
        const pageSize = Number.isFinite(configuredPageSize) ? Math.min(50, Math.max(1, configuredPageSize)) : 5;
        let milestonePage = 0;
        const pageCount = Math.ceil(indexedMilestones.length / pageSize);

        const $pager = $('<div class="rst-milestone-pager"></div>');
        const $prev = $('<button type="button" class="rst-milestone-page-btn" title="Previous milestones"><i class="fa-solid fa-chevron-left"></i></button>');
        const $status = $('<span class="rst-milestone-page-status"></span>');
        const $next = $('<button type="button" class="rst-milestone-page-btn" title="Next milestones"><i class="fa-solid fa-chevron-right"></i></button>');
        $pager.append($prev, $status, $next);

        const renderMilestonePage = () => {
            $list.empty();
            const start = milestonePage * pageSize;
            const visibleMilestones = indexedMilestones.slice(start, start + pageSize);
            for (const { milestone, originalIndex } of visibleMilestones) {
                const $item = $('<div class="rst-milestone-item"></div>');
                const $head = $('<div class="rst-milestone-head"></div>');
                $head.append($('<div class="rst-milestone-title"></div>').text(milestone.title || 'Milestone'));
                const $actions = $('<div class="rst-milestone-actions"></div>');
                const $edit = $('<button type="button" class="rst-milestone-action" title="Edit milestone"><i class="fa-solid fa-pen"></i></button>');
                const $delete = $('<button type="button" class="rst-milestone-action danger" title="Delete milestone"><i class="fa-solid fa-trash"></i></button>');
                $edit.on('click', async (event) => {
                    const rstScope3 = captureChatScope();
                    event.preventDefault();
                    event.stopPropagation();
                    await rstScope3.wait(() => (editRelationshipMilestone(profile.id, milestone, originalIndex)));
                });
                $delete.on('click', async (event) => {
                    const rstScope4 = captureChatScope();
                    event.preventDefault();
                    event.stopPropagation();
                    await rstScope4.wait(() => (deleteRelationshipMilestone(profile.id, milestone, originalIndex)));
                });
                $actions.append($edit, $delete);
                $head.append($actions);
                $item.append($head);
                $item.append($('<div class="rst-milestone-description"></div>').text(milestone.description || ''));
                $list.append($item);
            }

            const end = Math.min(start + pageSize, indexedMilestones.length);
            $status.text(`${start + 1}\u2013${end} of ${indexedMilestones.length}`);
            $prev.prop('disabled', milestonePage === 0);
            $next.prop('disabled', milestonePage >= pageCount - 1);
        };

        $prev.on('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (milestonePage > 0) {
                milestonePage -= 1;
                renderMilestonePage();
            }
        });
        $next.on('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (milestonePage < pageCount - 1) {
                milestonePage += 1;
                renderMilestonePage();
            }
        });

        renderMilestonePage();
        $details.append($list);
        if (pageCount > 1) $details.append($pager);
        $card.append($details);
    }

    // ── Dossier: relationship matrix ──
    $card.append('<div class="rst-d-section-lbl" style="margin-top:14px">Relationship matrix</div>');
    const $matrix = $('<div class="rst-d-matrix"></div>');
    for (const cat of STAT_CATEGORIES) {
        $matrix.append(renderStatCategoryForLibrary(cat, profile));
    }
    $card.append($matrix);

    $pane.append($card);
}


async function editRelationshipMilestone(characterId, milestone, fallbackIndex) {
    const rstScope5 = captureChatScope();

    const safe = (value) => $("<div>").text(String(value ?? "")).html();
    const domains = new Set(Array.isArray(milestone?.domains) ? milestone.domains : []);
    const domainChecks = STAT_CATEGORIES.map((cat) => `
        <label class="rst-milestone-domain-check">
            <input type="checkbox" data-rst-ms-domain="${cat}" ${domains.has(cat) ? "checked" : ""}>
            ${cat.charAt(0).toUpperCase() + cat.slice(1)}
        </label>`).join("");

    const html = `
        <div class="rst-milestone-edit">
            <div class="rst-lockedit-title">Edit relationship milestone</div>
            <div class="rst-lockedit-hint">Correct the milestone wording or relationship domains. This does not alter relationship stats, Trajectory, or update history.</div>
            <label class="rst-lockedit-label">Title</label>
            <input type="text" id="rst-ms-title" value="${safe(milestone?.title || "")}" maxlength="160">
            <label class="rst-lockedit-label">Description</label>
            <textarea id="rst-ms-description" rows="6" maxlength="1200">${safe(milestone?.description || "")}</textarea>
            <label class="rst-lockedit-label">Domains</label>
            <div class="rst-milestone-domain-row">${domainChecks}</div>
        </div>`;

    const popup = new Popup(html, POPUP_TYPE.CONFIRM, "", { okButton: "Save milestone", cancelButton: "Cancel" });
    const showPromise = popup.show();
    const $dlg = $("dialog.popup").last();
    const result = await rstScope5.wait(() => (showPromise));
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    const title = String($dlg.find("#rst-ms-title").val() || "").trim().slice(0, 160);
    const description = String($dlg.find("#rst-ms-description").val() || "").trim().slice(0, 1200);
    if (!title || !description) {
        toastr?.warning?.("Milestones need both a title and description.");
        return;
    }

    const selectedDomains = [];
    $dlg.find("[data-rst-ms-domain]").each(function () {
    if (!rstScope5.isCurrent()) return;

        if (this.checked && STAT_CATEGORIES.includes(this.dataset.rstMsDomain)) selectedDomains.push(this.dataset.rstMsDomain);
    });

    const latest = getCharacterProfile(characterId);
    if (!latest) return;
    const current = Array.isArray(latest.relationshipMilestones) ? [...latest.relationshipMilestones] : [];
    const index = findMilestoneIndex(current, milestone, fallbackIndex);
    if (index < 0) {
        toastr?.warning?.("That milestone no longer exists. Refresh the profile and try again.");
        return;
    }
    const cleaned = { ...current[index] };
    delete cleaned.evidenceRefs;
    delete cleaned.messageRange;
    delete cleaned.evidencePreview;
    delete cleaned.candidateIds;
    current[index] = {
        ...cleaned,
        title,
        description,
        domains: selectedDomains,
        editedAt: Date.now(),
    };
    updateCharacterProfile(characterId, { relationshipMilestones: current });
    toastr?.success?.("Milestone updated.");
    reRenderCharacterList($("#rst-p-lib"));
}

async function deleteRelationshipMilestone(characterId, milestone, fallbackIndex) {
    const rstScope6 = captureChatScope();

    const confirmed = await rstScope6.wait(() => (Popup.show.confirm(
        "Delete Relationship Milestone",
        `Delete “${milestone?.title || "this milestone"}”? This removes only the milestone record; relationship stats and update logs are unchanged.`
    )));
    if (!confirmed) return;

    const latest = getCharacterProfile(characterId);
    if (!latest) return;
    const current = Array.isArray(latest.relationshipMilestones) ? [...latest.relationshipMilestones] : [];
    const index = findMilestoneIndex(current, milestone, fallbackIndex);
    if (index < 0) {
        toastr?.warning?.("That milestone no longer exists. Refresh the profile and try again.");
        return;
    }
    current.splice(index, 1);
    updateCharacterProfile(characterId, { relationshipMilestones: current });
    toastr?.success?.("Milestone deleted.");
    reRenderCharacterList($("#rst-p-lib"));
}

function findMilestoneIndex(milestones, milestone, fallbackIndex) {
    if (milestone?.id) {
        const byId = milestones.findIndex((item) => item?.id === milestone.id);
        return byId;
    }
    if (Number.isInteger(fallbackIndex) && fallbackIndex >= 0 && fallbackIndex < milestones.length) return fallbackIndex;
    return milestones.findIndex((item) => item === milestone);
}

async function showRelationshipConditionDetail(profile, condition) {
    const rstScope7 = captureChatScope();

    const def = getRelationshipConditionDefinition(condition?.type);
    if (!def) return;
    const safe = (value) => $("<div>").text(String(value || "")).html();
    const html = `
        <div style="text-align:left;font-size:13px;line-height:1.6">
            <div style="display:flex;align-items:center;gap:8px;font-size:16px;font-weight:600;margin-bottom:8px">
                <i class="fa-solid ${def.icon}"></i> ${safe(def.label)}
            </div>
            <div style="margin-bottom:10px">${safe(def.meaning)}</div>
            <div style="font-weight:600;margin-top:8px">Internal stat-update effect</div>
            <div>${safe(def.effect)}</div>
            <div style="font-weight:600;margin-top:8px">Why it is active</div>
            <div>${safe(condition.reason || "No specific reason recorded.")}</div>
            <div style="font-weight:600;margin-top:8px">Resolves when</div>
            <div>${safe(condition.resolution || "No resolution condition recorded.")}</div>
        </div>`;
    const popup = new Popup(html, POPUP_TYPE.TEXT, `${def.label} — ${profile.name}`, { okButton: "Close" });
    await rstScope7.wait(() => popup.show());
}

// ─── Profile Picture: Upload, Crop, Remove ────────────────

function triggerAvatarUpload(profile) {
    const $input = $("#rst-avatar-upload");
    if ($input.length === 0) return;

    $input.data("profile-id", profile.id);

    $input.off("change").on("change", function () {
        const file = this.files[0];
        if (!file) return;
        const charId = $input.data("profile-id");
        if (charId) {
            showCropDialog(file, charId);
        }
        this.value = "";
    });

    $input[0].click();
}

/**
 * Show the crop dialog for a selected image file.
 * Supports drag-to-reposition AND corner-drag-to-resize the crop square.
 */
async function showCropDialog(file, charId) {
    const rstScope11 = captureChatScope();

    const dataUrl = await rstScope11.wait(() => (new Promise((resolve, reject) => {
    if (!rstScope11.isCurrent()) return;

        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    })));

    const cropId = "rst-crop-" + Date.now();

    // Crop state
    const cropState = { left: 0, top: 0, size: 0, displayW: 0, displayH: 0, ready: false };
    let imgEl = null;

    // Handle types: null (move), or "nw"/"ne"/"sw"/"se" (resize from that corner)
    const html = `
        <h3>Crop Profile Picture</h3>
        <p style="font-size:12px;color:var(--SmartThemeBodyColor,#999);margin-bottom:8px">
            Drag to reposition. Drag corners to resize.
        </p>
        <div id="${cropId}-wrap" style="position:relative;overflow:hidden;background:#111;border-radius:4px;user-select:none;margin:0 auto">
            <img id="${cropId}-img" src="${dataUrl}" style="display:block;max-width:100%;pointer-events:none" draggable="false">
            <div id="${cropId}-overlay" style="position:absolute;border:2px dashed #fff;box-shadow:0 0 0 9999px rgba(0,0,0,0.5);pointer-events:none;box-sizing:border-box"></div>
            <div id="${cropId}-h-nw" class="rst-crop-handle" style="position:absolute;width:14px;height:14px;background:#fff;border:2px solid #333;cursor:nwse-resize;z-index:2"></div>
            <div id="${cropId}-h-ne" class="rst-crop-handle" style="position:absolute;width:14px;height:14px;background:#fff;border:2px solid #333;cursor:nesw-resize;z-index:2"></div>
            <div id="${cropId}-h-sw" class="rst-crop-handle" style="position:absolute;width:14px;height:14px;background:#fff;border:2px solid #333;cursor:nesw-resize;z-index:2"></div>
            <div id="${cropId}-h-se" class="rst-crop-handle" style="position:absolute;width:14px;height:14px;background:#fff;border:2px solid #333;cursor:nwse-resize;z-index:2"></div>
        </div>
    `;

    function positionHandles($handles) {
        const hw = 7; // half handle width
        $handles.nw.css({ left: (cropState.left - hw) + "px", top: (cropState.top - hw) + "px" });
        $handles.ne.css({ left: (cropState.left + cropState.size - hw) + "px", top: (cropState.top - hw) + "px" });
        $handles.sw.css({ left: (cropState.left - hw) + "px", top: (cropState.top + cropState.size - hw) + "px" });
        $handles.se.css({ left: (cropState.left + cropState.size - hw) + "px", top: (cropState.top + cropState.size - hw) + "px" });
    }

    /** Perform the actual crop using current cropState */
    function doCrop() {
        if (!cropState.ready || !imgEl) return dataUrl;
        const canvas = document.createElement("canvas");
        canvas.width = cropState.size;
        canvas.height = cropState.size;
        const ctx = canvas.getContext("2d");
        const scaleX = imgEl.naturalWidth / cropState.displayW;
        const scaleY = imgEl.naturalHeight / cropState.displayH;
        ctx.drawImage(
            imgEl,
            Math.round(cropState.left * scaleX),
            Math.round(cropState.top * scaleY),
            Math.round(cropState.size * scaleX),
            Math.round(cropState.size * scaleY),
            0, 0,
            cropState.size, cropState.size
        );
        return canvas.toDataURL("image/jpeg", 0.85);
    }

    const popup = new Popup(html, POPUP_TYPE.TEXT, "", {
        customButtons: [
            {
                text: "Skip crop",
                result: 1,
                action: async () => {
    if (!rstScope11.isCurrent()) return;
    const rstScope12 = captureChatScope();

                    updateCharacterProfile(charId, { avatar: dataUrl });
                    toastr?.success?.("Profile picture updated.");
                    renderLibraryTab($("#rst-p-lib"));
                    popup.complete(1);
                },
            },
            {
                text: "Crop & Save",
                result: 2,
                action: async () => {
    if (!rstScope11.isCurrent()) return;
    const rstScope13 = captureChatScope();

                    const cropped = doCrop();
                    updateCharacterProfile(charId, { avatar: cropped });
                    toastr?.success?.("Profile picture saved.");
                    renderLibraryTab($("#rst-p-lib"));
                    popup.complete(2);
                },
            },
        ],
        okButton: "Cancel",
    });

    // Wire up the crop UI after the dialog DOM is rendered
    setTimeout(() => {
    if (!rstScope11.isCurrent()) return;

        const $dialog = $("dialog.popup").last();
        if (!$dialog.length) return;

        const $wrap = $dialog.find(`#${cropId}-wrap`);
        const $img = $dialog.find(`#${cropId}-img`);
        const $overlay = $dialog.find(`#${cropId}-overlay`);
        const $handles = {
            nw: $dialog.find(`#${cropId}-h-nw`),
            ne: $dialog.find(`#${cropId}-h-ne`),
            sw: $dialog.find(`#${cropId}-h-sw`),
            se: $dialog.find(`#${cropId}-h-se`),
        };

        if (!$img.length || !$wrap.length) return;
        imgEl = $img[0];

        const setupCrop = () => {
    if (!rstScope11.isCurrent()) return;

            cropState.displayW = imgEl.clientWidth;
            cropState.displayH = imgEl.clientHeight;
            cropState.size = Math.min(cropState.displayW, cropState.displayH, 260);
            cropState.left = (cropState.displayW - cropState.size) / 2;
            cropState.top = (cropState.displayH - cropState.size) / 2;
            cropState.ready = true;

            $overlay.css({
                left: cropState.left + "px",
                top: cropState.top + "px",
                width: cropState.size + "px",
                height: cropState.size + "px",
            });
            positionHandles($handles);

            // ── Drag states ──
            let action = null; // null | 'move' | 'resize-nw' | 'resize-ne' | 'resize-sw' | 'resize-se'
            let dragStartX = 0, dragStartY = 0;
            let origLeft = 0, origTop = 0, origSize = 0;

            function clampSize(val) {
                return Math.max(40, Math.min(cropState.displayW, cropState.displayH, val));
            }

            // Move: mousedown on the wrap itself (not handles)
            $wrap.on("mousedown", function (e) {
    if (!rstScope11.isCurrent()) return;

                if ($(e.target).closest(".rst-crop-handle").length) return; // let handles handle it
                action = "move";
                dragStartX = e.clientX;
                dragStartY = e.clientY;
                origLeft = cropState.left;
                origTop = cropState.top;
                e.preventDefault();
            });

            // Resize: mousedown on handles
            Object.entries($handles).forEach(([corner, $h]) => {
    if (!rstScope11.isCurrent()) return;

                $h.on("mousedown", function (e) {
    if (!rstScope11.isCurrent()) return;

                    action = "resize-" + corner;
                    dragStartX = e.clientX;
                    dragStartY = e.clientY;
                    origLeft = cropState.left;
                    origTop = cropState.top;
                    origSize = cropState.size;
                    e.preventDefault();
                    e.stopPropagation();
                });
            });

            $(document).on("mousemove.rst-crop", function (e) {
    if (!rstScope11.isCurrent()) return;

                if (!action) return;
                const dx = e.clientX - dragStartX;
                const dy = e.clientY - dragStartY;

                if (action === "move") {
                    cropState.left = Math.max(0, Math.min(cropState.displayW - cropState.size, origLeft + dx));
                    cropState.top = Math.max(0, Math.min(cropState.displayH - cropState.size, origTop + dy));
                } else if (action === "resize-nw") {
                    // Fixed: bottom-right corner. New size = old size - max(dx, dy) (keep square)
                    const delta = Math.max(dx, dy); // both negative when dragging nw
                    const newSize = clampSize(origSize - delta);
                    cropState.size = newSize;
                    cropState.left = origLeft + origSize - newSize;
                    cropState.top = origTop + origSize - newSize;
                } else if (action === "resize-ne") {
                    const delta = Math.max(-dx, dy); // dx positive, dy negative → size change
                    const newSize = clampSize(origSize + delta);
                    cropState.size = newSize;
                    // Keep top fixed; left stays at origLeft
                    cropState.top = origTop + origSize - newSize;
                    // left stays: actually for ne, left is fixed, top moves. NewSize affects top.
                    // Correct: left fixed, right expands. Left=origLeft, top=origTop + origSize - newSize
                } else if (action === "resize-sw") {
                    const delta = Math.max(dx, -dy);
                    const newSize = clampSize(origSize + delta);
                    cropState.size = newSize;
                    // left is fixed (origLeft), bottom expands. top=origTop
                    cropState.left = origLeft + origSize - newSize;
                } else if (action === "resize-se") {
                    const delta = Math.max(dx, dy);
                    const newSize = clampSize(origSize + delta);
                    cropState.size = newSize;
                    // left and top stay fixed
                }

                // Clamp final position
                cropState.left = Math.max(0, Math.min(cropState.displayW - cropState.size, cropState.left));
                cropState.top = Math.max(0, Math.min(cropState.displayH - cropState.size, cropState.top));

                $overlay.css({
                    left: cropState.left + "px",
                    top: cropState.top + "px",
                    width: cropState.size + "px",
                    height: cropState.size + "px",
                });
                positionHandles($handles);
            });

            $(document).on("mouseup.rst-crop", function () {
    if (!rstScope11.isCurrent()) return;

                action = null;
            });
        };

        if (imgEl.complete && imgEl.naturalWidth > 0) {
            setupCrop();
        } else {
            $img.on("load.rst-crop", setupCrop);
        }
    }, 100);

    await rstScope11.wait(() => (popup.show()));

    $(document).off("mousemove.rst-crop");
    $(document).off("mouseup.rst-crop");
}

/**
 * Remove the profile picture for a character.
 */
async function removeProfilePicture(profile) {
    const rstScope14 = captureChatScope();

    const confirmed = await rstScope14.wait(() => (Popup.show.confirm(
        "Remove Profile Picture",
        `Remove ${profile.name}'s profile picture?`
    )));
    if (!confirmed) return;

    updateCharacterProfile(profile.id, { avatar: null });
    profile.avatar = null;
    toastr?.success?.("Profile picture removed.");
    const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
}

// ─── Folder Picker ────────────────────────────────────────

function showFolderPicker($anchor, profile) {
    closeFolderPicker();

    const folders = getFolders();
    const $picker = $(`<div class="rst-folder-picker show"></div>`);

    buildPickerItems($picker, folders, profile);

    // Append inside the RST panel/popout so the picker is contained
    // within the same stacking context and clicks don't fall through
    // to ST UI elements (like the toolbar puzzle icon) behind the popup.
    const $rstRoot = $('#rst-popout-content').length
        ? $('#rst-popout-content')
        : $('#rst_container');
    $rstRoot.append($picker);
    $picker.css({ position: 'absolute' });

    const anchorRect = $anchor[0].getBoundingClientRect();
    const rootRect = $rstRoot[0].getBoundingClientRect();
    const pickerW = 160;
    const pickerH = 200;
    let left = anchorRect.left - rootRect.left;
    let top = anchorRect.bottom - rootRect.top + 4;
    if (left + pickerW > rootRect.width) left = rootRect.width - pickerW - 4;
    if (left < 0) left = 0;
    $picker.css({ left, top });

    activeFolderPicker = $picker[0];

    // Register dismiss handler immediately (not in setTimeout) so it is active
    // before the current click finishes bubbling. Use a flag to ignore the
    // triggering click itself — without this the picker closes instantly.
    let skipFirst = true;
    $(document).on("click.rst-folder-picker", function (e) {
        if (skipFirst) { skipFirst = false; return; }
        if ($(e.target).closest(".rst-folder-picker").length) {
            e.stopPropagation();
            return;
        }
        if (!$(e.target).closest(".rst-folder-label").length) {
            closeFolderPicker();
        }
    });
}

/**
 * Show the folder picker at a specific screen position (used from context menus).
 */
function showFolderPickerAt(x, y, char) {
    closeFolderPicker();

    const folders = getFolders();
    const $picker = $(`<div class="rst-folder-picker show"></div>`);

    buildPickerItems($picker, folders, char);

    const $rstRoot2 = $('#rst-popout-content').length
        ? $('#rst-popout-content')
        : $('#rst_container');
    $rstRoot2.append($picker);
    $picker.css({ position: 'absolute' });

    const rootRect2 = $rstRoot2[0].getBoundingClientRect();
    let left2 = x - rootRect2.left;
    let top2 = y - rootRect2.top;
    const pickerW2 = 160;
    const pickerH2 = 200;
    if (left2 + pickerW2 > rootRect2.width) left2 = rootRect2.width - pickerW2 - 4;
    if (top2 + pickerH2 > rootRect2.height) top2 = top2 - pickerH2 - 4;
    if (left2 < 0) left2 = 0;
    $picker.css({ left: left2, top: top2 });

    activeFolderPicker = $picker[0];

    let skipFirst2 = true;
    $(document).on("click.rst-folder-picker", function (e) {
        if (skipFirst2) { skipFirst2 = false; return; }
        if ($(e.target).closest(".rst-folder-picker").length) {
            e.stopPropagation();
            return;
        }
        closeFolderPicker();
    });
}

/**
 * Build folder picker items into a container.
 */
function buildPickerItems($container, folders, profile) {
    for (const folder of folders) {
        const isCurrent = profile.folderId === folder.id;
        const $item = $(`<div class="rst-folder-pick-item${isCurrent ? " on" : ""}" data-folder-id="${escapeHtml(folder.id)}">
            <i class="fa-solid fa-folder" style="font-size:12px;color:var(--rst-accent);margin-right:6px"></i>${escapeHtml(folder.name)}
            ${isCurrent ? '<span style="margin-left:auto;font-size:11px;color:var(--rst-avatar-text)">✓</span>' : ""}
        </div>`);

        $item.on("click", function (e) {
            e.stopPropagation();
            e.stopImmediatePropagation();
            const folderId = $(this).data("folder-id");
            $(document).off("click.rst-folder-picker");
            moveCharToFolder(profile.id, folderId);
            profile.folderId = folderId;
            closeFolderPicker();
            setTimeout(() => { const $pane = $("#rst-p-lib"); reRenderCharacterList($pane); }, 0);
            toastr?.success?.("Character moved to folder.");
        });

        $container.append($item);
    }

    const isUnfiled = !profile.folderId;
    const $unfiledItem = $(`<div class="rst-folder-pick-item${isUnfiled ? " on" : ""}">
        <i class="fa-solid fa-folder-open" style="font-size:12px;color:var(--rst-text-muted);margin-right:6px"></i>Unfiled
        ${isUnfiled ? '<span style="margin-left:auto;font-size:11px;color:var(--rst-avatar-text)">✓</span>' : ""}
    </div>`);

    $unfiledItem.on("click", function (e) {
        e.stopPropagation();
        e.stopImmediatePropagation();
        $(document).off("click.rst-folder-picker");
        moveCharToFolder(profile.id, null);
        profile.folderId = null;
        closeFolderPicker();
        setTimeout(() => { const $pane = $("#rst-p-lib"); reRenderCharacterList($pane); }, 0);
        toastr?.success?.("Character moved to unfiled.");
    });

    $container.append($unfiledItem);
}

function closeFolderPicker() {
    $(document).off("click.rst-folder-picker");
    if (activeFolderPicker) {
        $(activeFolderPicker).remove();
        activeFolderPicker = null;
    }
}

// ─── Context Menus ────────────────────────────────────────

function showCharContextMenu(e, char) {
    closeContextMenu();
    closeFolderPicker();

    const $menu = $(`<div class="rst-ctx-menu show"></div>`);

    // Move to folder — opens standalone folder picker at cursor position
    const $moveItem = $(`<div class="rst-ctx-item">
        <i class="fa-solid fa-folder" style="font-size:14px;color:var(--rst-text-muted)"></i>Move to folder
        <i class="fa-solid fa-chevron-right" style="margin-left:auto;font-size:11px;color:var(--rst-text-muted)"></i>
    </div>`);
    $moveItem.on("click", function (evt) {
        evt.stopPropagation();
        $(document).off("click.rst-ctx-menu");
        $(document).off("click.rst-folder-picker");
        closeContextMenu();
        showFolderPickerAt(e.clientX, e.clientY, char);
    });
    $menu.append($moveItem);

    // Delete character
    $menu.append('<div class="rst-ctx-divider"></div>');
    const $deleteItem = $(`<div class="rst-ctx-item" style="color:var(--rst-danger)">
        <i class="fa-solid fa-trash" style="font-size:14px"></i>Delete character
    </div>`);
    $deleteItem.on("click", async function () {
    const rstScope15 = captureChatScope();

        closeContextMenu();
        await rstScope15.wait(() => (confirmDeleteCharacter(char)));
    });
    $menu.append($deleteItem);

    $("body").append($menu);
    activeCtxMenu = $menu[0];
    requestAnimationFrame(() => {
        const btnRect = e.target.getBoundingClientRect();
        const menuH = $menu.outerHeight() || 200;
        let menuLeft = btnRect.right - 170;
        let menuTop = btnRect.bottom + 4;
        if (menuTop + menuH > window.innerHeight) menuTop = btnRect.top - menuH - 4;
        if (menuLeft < 0) menuLeft = 4;
        $menu.css({ left: menuLeft, top: menuTop });
        $menu.addClass("show");
    });

    let skipFirstCtx = true;
    $(document).on("click.rst-ctx-menu", function (evt) {
        if (skipFirstCtx) { skipFirstCtx = false; return; }
        if ($(evt.target).closest(".rst-ctx-menu").length) {
            evt.stopPropagation();
            return;
        }
        $(document).off("click.rst-ctx-menu");
        closeContextMenu();
    });
}

function showFolderContextMenu(e, folder) {
    closeContextMenu();
    closeFolderPicker();

    const $menu = $(`<div class="rst-ctx-menu show"></div>`);

    const $renameItem = $(`<div class="rst-ctx-item">
        <i class="fa-solid fa-pen" style="font-size:14px;color:var(--rst-text-muted)"></i>Rename folder
    </div>`);
    $renameItem.on("click", async function () {
    const rstScope16 = captureChatScope();

        closeContextMenu();
        const newName = await rstScope16.wait(() => (Popup.show.input("Rename folder", "Enter new folder name:", folder.name)));
        if (newName && newName.trim() && newName.trim() !== folder.name) {
            renameFolder(folder.id, newName.trim());
            const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
        }
    });
    $menu.append($renameItem);
    // Move Up / Move Down
    const $moveUpItem = $(`<div class="rst-ctx-item"><i class="fa-solid fa-arrow-up" style="font-size:14px;color:var(--rst-text-muted)"></i>Move Up</div>`);
    $moveUpItem.on("click", function () {
        closeContextMenu();
        const allFolders = getFolders();
        const idx = allFolders.findIndex(f => f.id === folder.id);
        if (idx > 0) { const [moved] = allFolders.splice(idx, 1); allFolders.splice(idx - 1, 0, moved); saveFolders(allFolders); const $pane = $("#rst-p-lib"); reRenderCharacterList($pane); }
    });
    $menu.append($moveUpItem);

    const $moveDownItem = $(`<div class="rst-ctx-item"><i class="fa-solid fa-arrow-down" style="font-size:14px;color:var(--rst-text-muted)"></i>Move Down</div>`);
    $moveDownItem.on("click", function () {
        closeContextMenu();
        const allFolders = getFolders();
        const idx = allFolders.findIndex(f => f.id === folder.id);
        if (idx >= 0 && idx < allFolders.length - 1) { const [moved] = allFolders.splice(idx, 1); allFolders.splice(idx + 1, 0, moved); saveFolders(allFolders); const $pane = $("#rst-p-lib"); reRenderCharacterList($pane); }
    });
    $menu.append($moveDownItem);


    $menu.append('<div class="rst-ctx-divider"></div>');
    const $deleteItem = $(`<div class="rst-ctx-item" style="color:var(--rst-danger)">
        <i class="fa-solid fa-trash" style="font-size:14px"></i>Delete folder
    </div>`);
    $deleteItem.on("click", async function () {
    const rstScope17 = captureChatScope();

        closeContextMenu();
        await rstScope17.wait(() => (confirmDeleteFolder(folder)));
    });
    $menu.append($deleteItem);

    $("body").append($menu);
    activeCtxMenu = $menu[0];
    requestAnimationFrame(() => {
        const btnRect = e.target.getBoundingClientRect();
        const menuH = $menu.outerHeight() || 200;
        let menuLeft = btnRect.right - 170;
        let menuTop = btnRect.bottom + 4;
        if (menuTop + menuH > window.innerHeight) menuTop = btnRect.top - menuH - 4;
        if (menuLeft < 0) menuLeft = 4;
        $menu.css({ left: menuLeft, top: menuTop });
        $menu.addClass("show");
    });

    let skipFirstFCtx = true;
    $(document).on("click.rst-ctx-menu", function (evt) {
        if (skipFirstFCtx) { skipFirstFCtx = false; return; }
        if ($(evt.target).closest(".rst-ctx-menu").length || $(evt.target).closest(".rst-folder-menu-btn").length) {
            evt.stopPropagation();
            return;
        }
        closeContextMenu();
    });
}

function closeContextMenu() {
    $(document).off("click.rst-ctx-menu");
    if (activeCtxMenu) {
        $(activeCtxMenu).remove();
        activeCtxMenu = null;
    }
}

// ─── Folder Deletion Confirmation ─────────────────────────

async function confirmDeleteFolder(folder) {
    const rstScope18 = captureChatScope();

    const charsInFolder = getCharactersInFolder(folder.id);
    const count = charsInFolder.length;

    if (count === 0) {
        deleteFolderAndEject(folder.id);
        toastr?.info?.(`Folder "${folder.name}" deleted.`);
        const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
        return;
    }

    const confirmed = await rstScope18.wait(() => (Popup.show.confirm(
        "Delete Folder",
        `Delete folder "${folder.name}"?\n\n${count} character${count > 1 ? "s" : ""} will be ejected to unfiled status. No character data will be lost.`
    )));

    if (!confirmed) return;

    const ejected = deleteFolderAndEject(folder.id);
    toastr?.success?.(`Folder deleted. ${ejected} character${ejected !== 1 ? "s" : ""} moved to unfiled.`);
    const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
}

// ─── New Folder Dialog ────────────────────────────────────

async function showNewFolderDialog($pane) {
    const rstScope19 = captureChatScope();

    const name = await rstScope19.wait(() => (Popup.show.input("New folder", "Enter folder name:")));
    if (!name || !name.trim()) return;

    createFolder(name.trim());
    toastr?.success?.(`Folder "${name.trim()}" created.`);
    reRenderCharacterList($pane);
}

// ─── Stat Category Render ─────────────────────────────────

function findLatestCommentary(profile, cat, stat) {
    if (!profile.updateLog) return "";
    for (const entry of profile.updateLog) {
        const c = entry.commentary?.[cat]?.[stat];
        if (c && typeof c === "string" && c.trim()) return c.trim();
    }
    return "";
}

function renderStatCategoryForLibrary(cat, profile) {
    const catTitle = cat.charAt(0).toUpperCase() + cat.slice(1);
    const catIcon = cat === "platonic" ? "fa-user-group"
        : cat === "romantic" ? "fa-heart"
        : "fa-fire";
    const $cat = $(`<div class="rst-d-cat"></div>`);
    const catVisible = isStatCategoryVisible(profile, cat);
    const visIcon = catVisible ? "fa-eye" : "fa-eye-slash";
    const visTitle = catVisible
        ? `Hide ${catTitle} from main prompt injection, Stat Update LLM, and Scan Locks for this character`
        : `Show ${catTitle} to main prompt injection, Stat Update LLM, and Scan Locks for this character`;
    const hiddenBadge = catVisible ? "" : `<span style="font-size:10px;color:var(--rst-text-muted);font-weight:400" title="Hidden from main prompt injection, Stat Update LLM, and Scan Locks"><i class="fa-solid fa-eye-slash"></i> hidden from LLM</span>`;
    $cat.append(`<div class="rst-d-cat-h" style="display:flex;align-items:center;gap:6px"><span><i class="fa-solid ${catIcon}"></i> ${catTitle}</span>${hiddenBadge}<button class="rst-icon-btn rst-cat-vis-toggle" style="margin-left:auto;padding:1px 5px;font-size:10px" title="${visTitle}"><i class="fa-solid ${visIcon}"></i></button></div>`);
    $cat.find(".rst-cat-vis-toggle").on("click", async function (e) {
    const rstScope20 = captureChatScope();

        e.stopPropagation();
        await rstScope20.wait(() => (toggleStatCategoryVisibility(profile, cat)));
    });

    for (const stat of STAT_NAMES) {
        const val = profile.stats[cat][stat];
        const cls = val > 0 ? "p" : val < 0 ? "n" : "z";
        const commentary = findLatestCommentary(profile, cat, stat);
        const statLabel = stat.charAt(0).toUpperCase() + stat.slice(1);
        const sign = val >= 0 ? "+" : "";

        const lock = profile.hardLocks?.[cat]?.[stat];
        const cap = (lock && typeof lock.cap === 'number') ? lock.cap : null;
        const lockMarkup = cap !== null
            ? `<span class="rst-lock on" title="Capped at ${cap}%${lock.reason ? ' \u2014 ' + lock.reason.replace(/"/g,'') : ''}" data-cat="${cat}" data-stat="${stat}"><i class="fa-solid fa-lock"></i> HARD ${cap}%</span>`
            : `<span class="rst-lock" title="Set a hard cap" data-cat="${cat}" data-stat="${stat}"><i class="fa-solid fa-lock-open"></i></span>`;

        // Hard lock pressure indicator (only when a lock exists and has pressure).
        const lp = (cap !== null && lock.pressure) ? lock.pressure : null;
        let pressureMarkup = "";
        if (lp && (lp.value > 0 || lp.needsReview)) {
            const review = lp.needsReview;
            const titleTxt = (lp.reason ? String(lp.reason).replace(/"/g, "") : "Evidence against this lock");
            const pIcon = review ? "fa-triangle-exclamation" : "fa-gauge-high";
            const pText = review ? "review" : (lp.value + "/" + (lp.max || 5));
            const pClass = review ? "rst-pressure-badge review" : "rst-pressure-badge";
            pressureMarkup = '<span class="' + pClass + '" title="' + titleTxt + '" data-cat="' + cat + '" data-stat="' + stat + '"><i class="fa-solid ' + pIcon + '"></i> ' + pText + '</span>';
        }

        // Soft lock: conditional cap that auto-unlocks. Only shown when active & unmet.
        const slock = profile.softLocks?.[cat]?.[stat];
        const sActive = slock && typeof slock.cap === 'number' && !slock.met;
        const sResolved = slock && typeof slock.cap === 'number' && slock.met;
        let softMarkup = "";
        if (sActive) {
            softMarkup = `<span class="rst-softlock" title="Soft-capped at ${slock.cap}% until: ${(slock.condition||'').replace(/"/g,'')}${slock.progress ? '  |  Progress: ' + slock.progress.replace(/"/g,'') : ''}" data-cat="${cat}" data-stat="${stat}"><i class="fa-solid fa-hourglass-half"></i> SOFT ${slock.cap}%</span>`;
        } else if (sResolved) {
            // Resolved soft locks remain visible as a record (unlocked history).
            softMarkup = `<span class="rst-softlock met" title="Unlocked \u2014 condition met: ${(slock.condition||'').replace(/"/g,'')}" data-cat="${cat}" data-stat="${stat}"><i class="fa-solid fa-lock-open"></i> unlocked</span>`;
        }

        // mini bar: grows right from center for positive, left for negative
        const pct = Math.min(Math.abs(val) / 2, 50); // 100% maps to half the track
        const fillStyle = val >= 0
            ? `left:50%;width:${pct}%;background:var(--rst-pos,#1D9E75)`
            : `right:50%;width:${pct}%;background:var(--rst-neg,#D85A30)`;
        const barFill = val === 0 ? "" : `<div class="rst-d-track-fill" style="${fillStyle}"></div>`;
        // cap marker on the track
        const capMarker = (cap !== null && cap > 0)
            ? `<div class="rst-d-track-cap" style="left:${Math.min(50 + cap / 2, 100)}%" title="cap ${cap}%"></div>`
            : "";

        const $stat = $(`
            <div class="rst-d-stat">
                <div class="rst-d-stat-top">
                    <span class="rst-d-stat-name">${statLabel}</span>
                    <div class="rst-d-track">${barFill}${capMarker}</div>
                    ${softMarkup}
                    ${lockMarkup}
                    ${pressureMarkup}
                    <span class="rst-d-stat-val ${cls}">${sign}${val}%</span>
                </div>
                ${commentary ? `<div class="rst-d-stat-com">${escapeHtml(commentary)}</div>` : ""}
            </div>
        `);
        // Lock click -> prompt to set/clear cap
        $stat.find(".rst-lock").on("click", async function (e) {
    const rstScope21 = captureChatScope();

            e.stopPropagation();
            await rstScope21.wait(() => (editHardLock(profile, cat, stat)));
        });
        $stat.find(".rst-pressure-badge").on("click", async function (e) {
    const rstScope22 = captureChatScope();

            e.stopPropagation();
            await rstScope22.wait(() => (editHardLock(profile, cat, stat)));
        });
        $stat.find(".rst-softlock").on("click", async function (e) {
    const rstScope23 = captureChatScope();

            e.stopPropagation();
            await rstScope23.wait(() => (editSoftLock(profile, cat, stat)));
        });
        $cat.append($stat);
    }

    return $cat;
}

/**
 * Prompt the user to set or clear a hard-lock cap on a stat.
 */
async function editHardLock(profile, cat, stat) {
    const rstScope24 = captureChatScope();

    const lock = profile.hardLocks?.[cat]?.[stat] || { cap: null, reason: "" };
    const curCap = (typeof lock.cap === 'number') ? String(lock.cap) : "";
    const curReason = (lock.reason || "").toString();
    const statLabel = `${cat.charAt(0).toUpperCase() + cat.slice(1)} ${stat.charAt(0).toUpperCase() + stat.slice(1)}`;
    const hasLock = typeof lock.cap === 'number';
    const p = (hasLock && lock.pressure) ? lock.pressure : null;
    const pMax = p ? (p.max || 5) : 5;

    // Build the pressure section only when a lock exists.
    let pressureHtml = "";
    if (hasLock) {
        const recBlock = (p && p.needsReview && p.recommendation) ? `
            <div class="rst-pressure-review">
                <div class="rst-pressure-review-title"><i class="fa-solid fa-triangle-exclamation"></i> Lock review recommended</div>
                <div class="rst-pressure-review-rec">Recommendation: <b>${(p.recommendation.recommendation || "maintain").replace(/_/g, " ")}</b>${p.recommendation.recommendation === "raise_cap" ? ` → cap ${p.recommendation.recommendedCap}%` : ""}</div>
                <div class="rst-pressure-review-reason">${$("<div>").text(p.recommendation.reason || "").html()}</div>
                <label class="rst-scan-discard" style="margin-top:8px"><input type="checkbox" id="rst-hl-applyrec"> Apply this recommendation on Save</label>
            </div>` : "";
        pressureHtml = `
            <div class="rst-pressure-section">
                <label class="rst-lockedit-label">Hard lock pressure (evidence against the lock — does not change the stat)</label>
                <div class="rst-pressure-row">
                    <input type="number" id="rst-hl-pressure" class="rst-lockedit-cap" value="${p ? p.value : 0}" min="0" max="${pMax}" style="width:64px">
                    <span class="rst-pressure-of">/ ${pMax}</span>
                    <button type="button" id="rst-hl-pressure-reset" class="rst-btn" style="font-size:11px;padding:3px 9px">Reset to 0</button>
                </div>
                ${(p && p.reason) ? `<div class="rst-pressure-latest">Latest: ${$("<div>").text(p.reason).html()}</div>` : ""}
                ${recBlock}
            </div>`;
    }

    const html = `
        <div class="rst-lockedit">
            <div class="rst-lockedit-title">Hard lock — ${statLabel}</div>
            <div class="rst-lockedit-hint">Cap this stat cannot exceed through normal growth (-100 to 100). A critical can push past it and raise the cap. Clear the cap to remove the lock entirely.</div>
            <label class="rst-lockedit-label">Cap %</label>
            <input type="number" id="rst-hl-cap" class="rst-lockedit-cap" value="${curCap}" min="-100" max="100" placeholder="e.g. 40">
            <label class="rst-lockedit-label">Reason</label>
            <textarea id="rst-hl-reason" class="rst-lockedit-reason" rows="4" placeholder="Why this stat is capped.">${$("<div>").text(curReason).html()}</textarea>
            ${pressureHtml}
            <div class="rst-lockedit-hint" style="margin-top:6px">Tip: leave the Cap blank and Save to remove this lock.</div>
        </div>`;

    const popup = new Popup(html, POPUP_TYPE.CONFIRM, "", { okButton: "Save", cancelButton: "Cancel" });
    const showPromise = popup.show();
    const $dlg = $("dialog.popup").last();
    // Wire the reset button (live, inside the open dialog).
    $dlg.find("#rst-hl-pressure-reset").on("click", function () {
    if (!rstScope24.isCurrent()) return;

        $dlg.find("#rst-hl-pressure").val(0);
    });
    const result = await rstScope24.wait(() => (showPromise));
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    const capRaw = ($dlg.find("#rst-hl-cap").val() || "").toString().trim();
    const reasonRaw = ($dlg.find("#rst-hl-reason").val() || "").toString().trim();

    const { getCharacterProfile, updateCharacterProfile, ensurePressure, HARD_LOCK_PRESSURE_MAX } = await rstScope24.wait(() => (import("../data/characters.js")));
    const prof = getCharacterProfile(profile.id);
    if (!prof.hardLocks) return;

    if (capRaw === "") {
        // Blank cap = remove the lock (and its pressure).
        prof.hardLocks[cat][stat] = { cap: null, reason: "" };
        updateCharacterProfile(profile.id, { hardLocks: prof.hardLocks });
        toastr?.success?.("Hard lock removed.");
        reRenderCharacterList($("#rst-p-lib"));
        return;
    }

    let v = parseInt(capRaw, 10);
    if (isNaN(v)) { toastr?.warning?.("Enter a number for the cap, or leave it blank to remove the lock."); return; }
    v = Math.max(-100, Math.min(100, v));
    const reason = reasonRaw || curReason || "Set manually";

    // Preserve the existing pressure object; only update its value from the field.
    const existing = prof.hardLocks[cat][stat] || {};
    const entry = { cap: v, reason };
    entry.pressure = (existing.pressure && typeof existing.pressure === "object") ? existing.pressure : null;
    ensurePressure(entry);

    const pMaxNow = entry.pressure.max || HARD_LOCK_PRESSURE_MAX;
    let pv = parseInt(($dlg.find("#rst-hl-pressure").val() || "0").toString(), 10);
    if (isNaN(pv)) pv = entry.pressure.value;
    pv = Math.max(0, Math.min(pMaxNow, pv));

    // If the user manually drops pressure below max, clear the review flag.
    if (pv < pMaxNow) { entry.pressure.needsReview = false; }
    entry.pressure.value = pv;

    // Apply the LLM recommendation if the user ticked it.
    const applyRec = !!($dlg.find("#rst-hl-applyrec")[0]?.checked);
    if (applyRec && existing.pressure && existing.pressure.recommendation) {
        const rec = existing.pressure.recommendation;
        if (rec.recommendation === "raise_cap" && typeof rec.recommendedCap === "number") {
            const fromCap = entry.cap;
            entry.cap = Math.max(-100, Math.min(100, rec.recommendedCap));
            // Record the cap change in history so the LLM knows it moved and why.
            entry.pressure.history.push({ fromCap, toCap: entry.cap, reason: rec.reason || "", at: Date.now() });
            entry.pressure.value = 0;           // approving a cap change ALWAYS resets pressure
            entry.pressure.needsReview = false;
            entry.pressure.recommendation = null;
            entry.pressure.reason = `Cap raised ${fromCap}% → ${entry.cap}% via pressure review.`;
            toastr?.success?.(`Cap raised to ${entry.cap}%; pressure reset.`);
        } else if (rec.recommendation === "remove") {
            prof.hardLocks[cat][stat] = { cap: null, reason: "" };
            updateCharacterProfile(profile.id, { hardLocks: prof.hardLocks });
            toastr?.success?.("Hard lock removed via review.");
            reRenderCharacterList($("#rst-p-lib"));
            return;
        } else if (rec.recommendation === "convert_to_soft") {
            // Move it to a soft lock with the recommendation reason as the condition.
            if (!prof.softLocks) { /* normalized on read */ }
            prof.softLocks[cat][stat] = { cap: entry.cap, condition: rec.reason || "Converted from hard lock", progress: "", met: false, setAtScene: 0 };
            prof.hardLocks[cat][stat] = { cap: null, reason: "" };
            updateCharacterProfile(profile.id, { hardLocks: prof.hardLocks, softLocks: prof.softLocks });
            toastr?.success?.("Hard lock converted to a soft lock.");
            reRenderCharacterList($("#rst-p-lib"));
            return;
        } else {
            // maintain: just clear the review flag, keep pressure where it is.
            entry.pressure.needsReview = false;
            entry.pressure.recommendation = null;
        }
    }

    prof.hardLocks[cat][stat] = entry;
    updateCharacterProfile(profile.id, { hardLocks: prof.hardLocks });
    toastr?.success?.(`Cap set to ${v}%.`);
    reRenderCharacterList($("#rst-p-lib"));
}

/**
 * View or clear a soft lock on a stat. Soft locks are normally created by the
 * LLM (it defines the unlock condition), so this is mainly for inspecting the
 * condition/progress or removing a lock manually. Editing the prose condition
 * is also offered.
 */
async function toggleStatCategoryVisibility(profile, cat) {
    const rstScope25 = captureChatScope();

    const prof = getCharacterProfile(profile.id);
    if (!prof) return;
    const nextVisibility = { ...createBlankStatCategoryVisibility(), ...(prof.statCategoryVisibility || {}) };
    const currentlyVisible = nextVisibility[cat] !== false;
    nextVisibility[cat] = !currentlyVisible;
    updateCharacterProfile(profile.id, { statCategoryVisibility: nextVisibility });
    const catTitle = cat.charAt(0).toUpperCase() + cat.slice(1);
    toastr?.info?.(`${catTitle} stats for ${profile.name} are now ${nextVisibility[cat] ? "visible to prompts/LLMs" : "hidden from prompts/LLMs"}.`);
    try { const { updateInjection } = await rstScope25.wait(() => (import("../inject/promptInjector.js"))); updateInjection(); } catch (e) {}
    reRenderCharacterList($("#rst-p-lib"));
}

/**
 * Show the injection-visibility modal (eyeball toggle). Lets the user hide a
 * character's Personality (description), Notes, and stat categories from
 * prompt injection and RST internal LLM update/lock passes.
 */
async function showInjectionVisibilityModal(profile) {
    const rstScope26 = captureChatScope();

    const { getCharacterProfile, updateCharacterProfile, createBlankStatCategoryVisibility, ensureStatCategoryVisibility } = await rstScope26.wait(() => (import("../data/characters.js")));
    const p = getCharacterProfile(profile.id);
    ensureStatCategoryVisibility(p);

    const descHidden = !!p.suppressDescriptionInjection;
    const notesHidden = !!p.suppressNotesInjection;
    const vis = { ...createBlankStatCategoryVisibility(), ...(p.statCategoryVisibility || {}) };
    const hiddenCats = STAT_CATEGORIES.filter((cat) => vis[cat] === false);
    const anythingHidden = descHidden || notesHidden || hiddenCats.length > 0;

    const safeName = $("<div>").text(profile.name).html();
    const catRows = STAT_CATEGORIES.map((cat) => {
    if (!rstScope26.isCurrent()) return;

        const label = cat.charAt(0).toUpperCase() + cat.slice(1);
        const checked = vis[cat] === false ? "checked" : "";
        return `
            <label style="display:flex;align-items:flex-start;gap:8px;margin-bottom:8px;cursor:pointer">
                <input type="checkbox" id="rst-vis-cat-${cat}" ${checked}>
                <span><b>Hide ${label} stats</b><br><span style="color:var(--rst-text-muted);font-size:11px">Excludes this category from main prompt injection, Stat Update LLM adjustments, and Scan Locks.</span></span>
            </label>`;
    }).join("");

    const html = `
        <div style="text-align:left;font-size:13px;line-height:1.6">
            <div style="margin-bottom:10px;color:var(--rst-text-muted);font-size:12px">Choose what to HIDE for <b>${safeName}</b>. These settings apply only to this character profile.</div>
            <div style="font-weight:600;margin:6px 0 4px">Profile text sent to the main AI</div>
            <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer">
                <input type="checkbox" id="rst-vis-desc" ${descHidden ? "checked" : ""}> Hide Personality
            </label>
            <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer">
                <input type="checkbox" id="rst-vis-notes" ${notesHidden ? "checked" : ""}> Hide Notes
            </label>

            <div style="font-weight:600;margin:10px 0 4px;padding-top:8px;border-top:1px solid var(--rst-border)">Relationship stat categories</div>
            ${catRows}

            ${anythingHidden ? `<label style="display:flex;align-items:center;gap:8px;margin-top:6px;padding-top:8px;border-top:1px solid var(--rst-border);cursor:pointer"><input type="checkbox" id="rst-vis-showall"> <b>Show all</b> (unhide profile text and all stat categories)</label>` : ""}
        </div>`;

    const popup = new Popup(html, POPUP_TYPE.CONFIRM, "", { okButton: "Save", cancelButton: "Cancel" });
    const showPromise = popup.show();
    const $dlg = $("dialog.popup").last();
    const result = await rstScope26.wait(() => (showPromise));
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    const readChk = (id) => {
    if (!rstScope26.isCurrent()) return;

        const el = $dlg.find("#" + id)[0] || document.getElementById(id);
        return !!(el && el.checked);
    };
    const showAll = readChk("rst-vis-showall");
    let nextDesc, nextNotes, nextVisibility;
    if (showAll) {
        nextDesc = false;
        nextNotes = false;
        nextVisibility = createBlankStatCategoryVisibility();
    } else {
        nextDesc = readChk("rst-vis-desc");
        nextNotes = readChk("rst-vis-notes");
        nextVisibility = createBlankStatCategoryVisibility();
        for (const cat of STAT_CATEGORIES) {
            nextVisibility[cat] = !readChk(`rst-vis-cat-${cat}`);
        }
    }

    updateCharacterProfile(profile.id, {
        suppressDescriptionInjection: nextDesc,
        suppressNotesInjection: nextNotes,
        statCategoryVisibility: nextVisibility,
    });

    const hiddenNames = [];
    if (nextDesc) hiddenNames.push("Personality");
    if (nextNotes) hiddenNames.push("Notes");
    for (const cat of STAT_CATEGORIES) {
        if (nextVisibility[cat] === false) hiddenNames.push(cat.charAt(0).toUpperCase() + cat.slice(1) + " stats");
    }
    const msg = hiddenNames.length === 0
        ? "All profile fields and stat categories are visible."
        : `Hidden for ${profile.name}: ${hiddenNames.join(", ")}.`;
    toastr?.info?.(msg);

    try { const { updateInjection } = await rstScope26.wait(() => (import("../inject/promptInjector.js"))); updateInjection(); } catch (e) {}
    const $pane = $("#rst-p-lib");
    reRenderCharacterList($pane);
}

async function editSoftLock(profile, cat, stat) {
    const rstScope27 = captureChatScope();

    const sl = profile.softLocks?.[cat]?.[stat] || { cap: null, condition: "", progress: "", met: false };
    if (sl.cap === null) { toastr?.info?.("No soft lock on this stat."); return; }

    const statLabel = `${cat.charAt(0).toUpperCase() + cat.slice(1)} ${stat.charAt(0).toUpperCase() + stat.slice(1)}`;
    const curCap = (typeof sl.cap === 'number') ? String(sl.cap) : "";
    const curCond = (sl.condition || "").toString();
    const curProg = (sl.progress || "").toString();
    const statusNote = sl.met
        ? `This soft lock is UNLOCKED (condition met) and shown as history. Editing it will keep it as history unless you re-lock it by unticking "keep unlocked".`
        : `Capped at ${sl.cap}% until the condition is met. Edit the cap, condition, or progress below.`;

    const html = `
        <div class="rst-lockedit">
            <div class="rst-lockedit-title">Soft lock — ${statLabel}</div>
            <div class="rst-lockedit-hint">${statusNote}</div>
            <label class="rst-lockedit-label">Cap %</label>
            <input type="number" id="rst-sl-cap" class="rst-lockedit-cap" value="${curCap}" min="-100" max="100" placeholder="e.g. 45">
            <label class="rst-lockedit-label">Condition to unlock</label>
            <textarea id="rst-sl-cond" class="rst-lockedit-reason" rows="3" placeholder="What must happen for this stat to unlock — e.g. 'The persona must demonstrate consistent honesty before this guard can lower.'">${$("<div>").text(curCond).html()}</textarea>
            <label class="rst-lockedit-label">Progress notes</label>
            <textarea id="rst-sl-prog" class="rst-lockedit-reason" rows="3" placeholder="Running notes toward the condition (optional).">${$("<div>").text(curProg).html()}</textarea>
            ${sl.met ? `<label class="rst-scan-discard"><input type="checkbox" id="rst-sl-relock"> Re-lock this (treat condition as not yet met)</label>` : ""}
            <label class="rst-scan-discard"><input type="checkbox" id="rst-sl-remove"> Remove this soft lock entirely</label>
        </div>`;

    const popup = new Popup(html, POPUP_TYPE.CONFIRM, "", { okButton: "Save", cancelButton: "Cancel" });
    const showPromise = popup.show();
    const $dlg = $("dialog.popup").last();
    const result = await rstScope27.wait(() => (showPromise));
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    const { getCharacterProfile, updateCharacterProfile } = await rstScope27.wait(() => (import("../data/characters.js")));
    const prof = getCharacterProfile(profile.id);
    if (!prof.softLocks) return;

    const remove = !!($dlg.find("#rst-sl-remove")[0]?.checked);
    if (remove) {
        prof.softLocks[cat][stat] = { cap: null, condition: "", progress: "", met: false, setAtScene: 0 };
        updateCharacterProfile(profile.id, { softLocks: prof.softLocks });
        toastr?.success?.("Soft lock removed.");
        reRenderCharacterList($("#rst-p-lib"));
        return;
    }

    const capRaw = ($dlg.find("#rst-sl-cap").val() || "").toString().trim();
    let cap = parseInt(capRaw, 10);
    if (isNaN(cap)) { toastr?.warning?.("Enter a number for the cap, or tick Remove."); return; }
    cap = Math.max(-100, Math.min(100, cap));

    const condition = ($dlg.find("#rst-sl-cond").val() || "").toString().trim().slice(0, 1500);
    const progress = ($dlg.find("#rst-sl-prog").val() || "").toString().trim().slice(0, 1500);
    if (!condition) { toastr?.warning?.("A soft lock needs an unlock condition. Add one, or tick Remove."); return; }

    const existing = prof.softLocks[cat][stat] || {};
    let met = !!existing.met;
    if (existing.met) {
        const relock = !!($dlg.find("#rst-sl-relock")[0]?.checked);
        if (relock) met = false;
    }

    prof.softLocks[cat][stat] = {
        cap,
        condition,
        progress,
        met,
        setAtScene: typeof existing.setAtScene === 'number' ? existing.setAtScene : 0,
    };
    updateCharacterProfile(profile.id, { softLocks: prof.softLocks });
    toastr?.success?.("Soft lock updated.");
    reRenderCharacterList($("#rst-p-lib"));
}

// ─── Update Log Panel ─────────────────────────────────────

function toggleLogPanel(profile) {
    const $wrap = $("#rst-log-wrap");
    if ($wrap.is(":visible")) {
        $wrap.hide();
        return;
    }

    $wrap.empty();
    $wrap.append('<div class="rst-lbl">Update log (last 5 entries)</div>');

    if (!profile.updateLog || profile.updateLog.length === 0) {
        $wrap.append('<div style="font-size:12px;color:var(--rst-text-muted)">No update log entries yet.</div>');
    } else {
        for (const entry of profile.updateLog) {
            const $entry = renderLogEntry(entry, profile);
            $wrap.append($entry);
        }
    }

    $wrap.show();
}

function renderLogEntry(entry, profile) {
    const sceneNum = entry.sceneId?.replace("scene_", "") || "?";
    const timeAgo = formatTimeAgo(entry.timestamp);
    const msgRange = (entry.messageRange && typeof entry.messageRange.start === "number") ? `msgs ${entry.messageRange.start}–${entry.messageRange.end}` : null;

    const $entry = $(`<div class="rst-log-entry"></div>`);

    // ── Entry header: scene number + meta + net change summary ──
    const sourceLabel = entry.source === "batch_scan" ? "batch scan"
        : entry.source === "manual_edit" ? "manual edit"
        : entry.source === "scene_close" ? "scene close"
        : "";
    const metaBits = [msgRange, timeAgo, sourceLabel].filter(Boolean).join(" · ");

    // Count how many stats actually changed
    let changedCount = 0;
    for (const cat of STAT_CATEGORIES) {
        for (const stat of STAT_NAMES) {
            const b = entry.statsBefore?.[cat]?.[stat];
            const a = entry.statsAfter?.[cat]?.[stat];
            if (a === undefined) continue;
            if ((b !== undefined && b !== a) || (b === undefined && a !== 0)) changedCount++;
        }
    }

    $entry.append(`
        <div class="rst-log-head">
            <div class="rst-log-scene">Scene ${escapeHtml(sceneNum)}</div>
            <div class="rst-log-meta">${escapeHtml(metaBits)}</div>
            <div class="rst-log-changecount">${changedCount} change${changedCount === 1 ? "" : "s"}</div>
        </div>
    `);

    // Optional dynamic title transition
    if (entry.dynamicTitleBefore && entry.dynamicTitleAfter && entry.dynamicTitleBefore !== entry.dynamicTitleAfter) {
        $entry.append(`
            <div class="rst-log-dyn">
                <span class="rst-log-dyn-from">${escapeHtml(entry.dynamicTitleBefore)}</span>
                <i class="fa-solid fa-arrow-right-long" style="font-size:10px;opacity:0.6;margin:0 6px"></i>
                <span class="rst-log-dyn-to">${escapeHtml(entry.dynamicTitleAfter)}</span>
            </div>
        `);
    }

    // ── Per-category grouped changes ──
    const $changes = $('<div class="rst-log-changes"></div>');
    for (const cat of STAT_CATEGORIES) {
        const catTitle = cat.charAt(0).toUpperCase() + cat.slice(1);
        const catIcon = cat === "platonic" ? "fa-user-group" : cat === "romantic" ? "fa-heart" : "fa-fire";

        // Gather changed stats in this category
        const rows = [];
        for (const stat of STAT_NAMES) {
            const before = entry.statsBefore?.[cat]?.[stat];
            const after = entry.statsAfter?.[cat]?.[stat];
            if (after === undefined) continue;

            let changed = false, delta = "", cls = "z";
            if (before !== undefined && before !== after) {
                changed = true;
                cls = after > before ? "p" : "n";
                const diff = after - before;
                delta = `${before}% → ${after}% (${diff > 0 ? "+" : ""}${diff})`;
            } else if (before === undefined && after !== 0) {
                changed = true;
                cls = after > 0 ? "p" : "n";
                delta = `set to ${after}%`;
            }
            if (!changed) continue;

            const statTitle = stat.charAt(0).toUpperCase() + stat.slice(1);
            const statKey = cat + "." + stat;
            const commentary = entry.commentary?.[cat]?.[stat] || "";
            const isCritical = Array.isArray(entry.criticalStats) && entry.criticalStats.includes(statKey);
            rows.push({ statTitle, delta, cls, commentary, isCritical });
        }

        if (rows.length === 0) continue;

        const $catGroup = $(`<div class="rst-log-cat"><div class="rst-log-cat-h"><i class="fa-solid ${catIcon}"></i> ${catTitle}</div></div>`);
        for (const r of rows) {
            $catGroup.append(`
                <div class="rst-log-stat">
                    <div class="rst-log-stat-top">
                        <span class="rst-log-stat-name">${r.statTitle}${r.isCritical ? ' <span class="rst-log-crit"><i class="fa-solid fa-bolt"></i> critical</span>' : ''}</span>
                        <span class="rst-log-stat-delta ${r.cls}">${r.delta}</span>
                    </div>
                    ${r.commentary ? `<div class="rst-log-stat-com">${r.commentary}</div>` : ""}
                </div>
            `);
        }
        $changes.append($catGroup);
    }

    if (changedCount === 0) {
        $changes.append('<div class="rst-log-nochange">No stat changes recorded for this entry.</div>');
    }
    $entry.append($changes);

    const $btnRow = $(`
        <div class="rst-btn-row" style="margin-top:10px">
            <button class="rst-btn rst-rollback-btn"><i class="fa-solid fa-rotate-left" style="font-size:10px;margin-right:4px"></i>Rollback</button>
            <button class="rst-btn-danger rst-delete-log-btn"><i class="fa-solid fa-trash" style="font-size:10px;margin-right:4px"></i>Delete</button>
        </div>
    `);

    $btnRow.find(".rst-rollback-btn").on("click", () => {
        showRollbackConfirmation(profile, entry);
    });

    $btnRow.find(".rst-delete-log-btn").on("click", () => {
        removeUpdateLogEntryByTimestamp(profile.id, entry.timestamp);
        toastr?.success?.("Log entry deleted.");
        const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
    });

    $entry.append($btnRow);
    return $entry;
}

// ─── Rollback Confirmation ────────────────────────────────

async function showRollbackConfirmation(profile, entry) {
    const rstScope28 = captureChatScope();

    if (getCharacterProfile(profile.id)?.updateLog?.[0]?.timestamp !== entry.timestamp) return toastr?.warning?.("Roll back newer updates first so relationship history stays consistent.");
    const hasStatsBefore = !!entry.statsBefore;

    const detailLines = [
        "Are you sure you want to proceed? Rollbacks cannot be reversed.\n",
    ];

    if (hasStatsBefore) {
        detailLines.push(
            "Rolling back will restore:",
            "• All 12 stats to their previous values",
            `• Dynamic title to: "${entry.dynamicTitleBefore || "None"}"`,
            "• Narrative summary to previous version",
        );
        const systemChanges = entry.profileSystemChanges || {};
        if ((systemChanges.milestonesAdded || []).length) detailLines.push(`• Remove ${systemChanges.milestonesAdded.length} milestone(s) created by this update`);
        if ((systemChanges.conditionsAdded || []).length) detailLines.push(`• Remove ${systemChanges.conditionsAdded.length} temporary condition(s) created by this update`);
        if ((systemChanges.conditionsResolved || []).length) detailLines.push(`• Restore ${systemChanges.conditionsResolved.length} temporary condition(s) resolved by this update`);
    } else {
        detailLines.push(
            "⚠ No previous stats recorded for this entry.",
            "Rolling back will NOT change current stats — only the log entry will be removed.",
            `• Dynamic title will revert to: "${entry.dynamicTitleBefore || "None"}"`,
            "• Narrative summary will revert to previous version",
        );
    }

    const result = await rstScope28.wait(() => (Popup.show.confirm(
        hasStatsBefore ? "⚠ Rollback warning" : "⚠ Rollback — no previous stats recorded",
        detailLines.join("\n"),
    )));

    // Popup.show.confirm resolves with a BOOLEAN (unlike popup.show(), which
    // resolves with a POPUP_RESULT enum) — comparing it to the enum made this
    // gate silently reject every confirmation. Accept both semantics.
    if (result !== true && result !== POPUP_RESULT.AFFIRMATIVE) return;

    try {
        const latest = getCharacterProfile(profile.id);
        if (latest?.updateLog?.[0]?.timestamp !== entry.timestamp) throw new Error("History changed while this confirmation was open.");
        if (entry.stateAfter) {
            const { snapshotRelationshipState } = await rstScope28.wait(() => (import("../data/approval.js")));
            if (JSON.stringify(snapshotRelationshipState(latest)) !== JSON.stringify(entry.stateAfter)) throw new Error("Relationship data was edited after this update; rollback would overwrite those edits.");
        }
        if (hasStatsBefore) {
            updateCharacterStats(profile.id, entry.statsBefore);
        }

        const profileUpdates = {};
        // Restore the title unconditionally — a character who had NO title
        // before this update should lose the one it granted.
        profileUpdates.dynamicTitle = entry.dynamicTitleBefore || "";
        // Log entries carry the POST-update summary (there is no
        // narrativeSummaryBefore field), so the true previous summary lives on
        // the next-older entry. updateLog is newest-first (unshift order).
        const fullProfile = getCharacterProfile(profile.id);
        const log = Array.isArray(fullProfile?.updateLog) ? fullProfile.updateLog : [];
        const idx = log.findIndex(e => e.timestamp === entry.timestamp);
        const olderEntry = idx >= 0 ? log[idx + 1] : null;
        profileUpdates.narrativeSummary = olderEntry?.narrativeSummary ?? "";

        const systemChanges = entry.profileSystemChanges || {};
        if (Array.isArray(fullProfile?.relationshipMilestones)) {
            const removeMilestoneIds = new Set(systemChanges.milestonesAdded || []);
            profileUpdates.relationshipMilestones = fullProfile.relationshipMilestones.filter((ms) => !removeMilestoneIds.has(ms?.id));
        }
        if (Array.isArray(fullProfile?.relationshipConditions)) {
            const removeConditionIds = new Set(systemChanges.conditionsAdded || []);
            const restored = Array.isArray(systemChanges.conditionsResolved) ? systemChanges.conditionsResolved : [];
            let conditions = fullProfile.relationshipConditions.filter((condition) => !removeConditionIds.has(condition?.id));
            const existingIds = new Set(conditions.map((condition) => condition?.id));
            for (const condition of restored) {
                if (condition?.id && !existingIds.has(condition.id)) {
                    conditions.push(structuredClone(condition));
                    existingIds.add(condition.id);
                }
            }
            profileUpdates.relationshipConditions = conditions;
        }
        if (entry.stateBefore) {
            const { stats, ...rest } = entry.stateBefore;
            updateCharacterStats(profile.id, stats);
            Object.assign(profileUpdates, rest);
        }
        updateCharacterProfile(profile.id, profileUpdates);

        const sceneRef = entry.sceneId && entry.sceneId !== "" ? entry.sceneId : "manual edit";
        const sourceRef = entry.source || sceneRef;

        removeUpdateLogEntryByTimestamp(profile.id, entry.timestamp);

        toastr?.success?.(
            hasStatsBefore
                ? `Rollback complete. ${profile.name} stats restored to pre-${sourceRef} state.`
                : `Log entry removed. ${profile.name} stats left unchanged (no previous stats to restore).`
        );

        const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);

        const { updateInjection } = await rstScope28.wait(() => (import("../inject/promptInjector.js")));
        updateInjection();
    } catch (err) {
        console.error("[RST] Rollback failed:", err);
        toastr?.error?.(err.message || "Rollback failed.");
    }
}

// ─── Edit Stats Modal ───────────────────────────────────────

async function showEditStatsModal(profile) {
    const rstScope29 = captureChatScope();

    const catTitle = (cat) => cat.charAt(0).toUpperCase() + cat.slice(1);
    const statLabel = (s) => s.charAt(0).toUpperCase() + s.slice(1);

    let fieldsHtml = "";
    for (const cat of STAT_CATEGORIES) {
        fieldsHtml += `<div style="font-weight:600;margin:10px 0 4px;font-size:13px;color:var(--SmartThemeBodyColor,#ccc)">── ${catTitle(cat)} ──</div>`;
        for (const stat of STAT_NAMES) {
            const val = profile.stats[cat][stat];
            const commentary = findLatestCommentary(profile, cat, stat);
            fieldsHtml += `
                <div style="margin-bottom:8px">
                    <div style="font-size:12px;font-weight:500;margin-bottom:2px">${statLabel(stat)}</div>
                    <div style="display:flex;gap:6px;align-items:center">
                        <input type="number" min="-100" max="100" value="${val}"
                            data-cat="${cat}" data-stat="${stat}"
                            class="rst-edit-val" style="width:80px;flex-shrink:0;background:transparent;color:inherit">
                        <span style="font-size:11px;color:var(--SmartThemeBodyColor,#666)">%</span>
                    </div>
                    <textarea rows="2" data-cat="${cat}" data-stat="${stat}"
                        class="rst-edit-com" style="width:100%;margin-top:2px"
                        placeholder="Reason / commentary...">${escapeHtml(commentary)}</textarea>
                </div>
            `;
        }
    }

    const currentTitle = profile.dynamicTitle || "";
    const currentNarrative = profile.narrativeSummary || "";

    const html = `
        <h3>Edit Stats — ${escapeHtml(profile.name)}</h3>
        <p style="margin-bottom:6px;font-size:12px;color:var(--SmartThemeBodyColor,#999)">
            Edit stat values (−100 to +100) and their associated commentary.
            Old values will be saved in the update log.
        </p>
        <div style="max-height:60vh;overflow-y:auto;padding-right:4px">
            ${fieldsHtml}

            <div style="border-top:1px solid var(--SmartThemeBorderColor,#333);margin:12px 0 10px;padding-top:10px">
                <div style="font-weight:600;margin-bottom:4px;font-size:13px;color:var(--SmartThemeBodyColor,#ccc)">── Dynamic Title ──</div>
                <input type="text" id="rst-lib-edit-title" value="${escapeHtml(currentTitle)}"
                    style="width:100%;padding:5px 8px;font-size:12px;background:transparent;color:inherit">

                <div style="font-weight:600;margin:10px 0 4px;font-size:13px;color:var(--SmartThemeBodyColor,#ccc)">── Narrative Summary ──</div>
                <textarea id="rst-lib-edit-narrative" rows="3"
                    style="width:100%;padding:5px 8px;font-size:12px;resize:vertical">${escapeHtml(currentNarrative)}</textarea>
            </div>
        </div>
    `;

    const popup = new Popup(html, POPUP_TYPE.TEXT, "", {
        customButtons: [
            {
                text: "Save Changes",
                result: 1,
                action: async () => {
    if (!rstScope29.isCurrent()) return;
    const rstScope30 = captureChatScope();

                    const newStats = {};
                    const newCommentary = {};
                    for (const cat of STAT_CATEGORIES) {
                        newStats[cat] = {};
                        newCommentary[cat] = {};
                        for (const stat of STAT_NAMES) {
                            const valInput = document.querySelector(`.rst-edit-val[data-cat="${cat}"][data-stat="${stat}"]`);
                            const comInput = document.querySelector(`.rst-edit-com[data-cat="${cat}"][data-stat="${stat}"]`);
                            newStats[cat][stat] = parseInt(valInput?.value, 10) || 0;
                            newCommentary[cat][stat] = comInput?.value || "";
                        }
                    }

                    const titleInput = document.getElementById("rst-lib-edit-title");
                    const narrativeInput = document.getElementById("rst-lib-edit-narrative");
                    const newTitle = titleInput?.value || "";
                    const newNarrative = narrativeInput?.value || "";

                    const oldStats = cloneStats(profile.stats);

                    updateCharacterStats(profile.id, newStats);

                    updateCharacterProfile(profile.id, {
                        dynamicTitle: newTitle,
                        narrativeSummary: newNarrative,
                    });

                    addUpdateLogEntry(profile.id, {
                        statsBefore: oldStats,
                        statsAfter: newStats,
                        commentary: newCommentary,
                        source: "manual_edit",
                        timestamp: Date.now(),
                    });

                    toastr?.success?.(`${profile.name} stats updated.`);

                    const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
                    popup.complete(1);
                },
            },
        ],
        okButton: "Cancel",
    });

    await rstScope29.wait(() => (popup.show()));
}

// ─── Wand Modal (Profile Generation) ─────────────────────

async function showWandModal(profile) {
    const rstScope31 = captureChatScope();

    const html = `
        <h3>Generate profile</h3>
        <p style="margin-bottom:10px;font-size:12px;color:var(--SmartThemeBodyColor,#999)">
            Add an optional prompt or leave blank to generate from scene context alone.
        </p>
        <textarea id="rst-wand-input" rows="3" style="width:100%" placeholder="e.g. Focus on his psychology and emotional contradictions..."></textarea>
    `;

    const popup = new Popup(html, POPUP_TYPE.TEXT, "", {
        customButtons: [
            {
                text: "Generate from prompt",
                result: 2,
                action: async () => {
    if (!rstScope31.isCurrent()) return;
    const rstScope32 = captureChatScope();

                    const textarea = document.getElementById("rst-wand-input");
                    const prompt = textarea?.value?.trim() || "";
                    await rstScope32.wait(() => (runProfileGen(profile.name, prompt, false)));
                    popup.complete(2);
                },
            },
            {
                text: "Generate from scene",
                result: 3,
                action: async () => {
    if (!rstScope31.isCurrent()) return;
    const rstScope33 = captureChatScope();

                    await rstScope33.wait(() => (runProfileGen(profile.name, "", true)));
                    popup.complete(3);
                },
            },
        ],
        okButton: "Cancel",
    });

    await rstScope31.wait(() => (popup.show()));
}

async function runProfileGen(name, prompt, fromScene) {
    const rstScope34 = captureChatScope();

    showPanelLoading(`Generating profile for ${name}...`);
    try {
        const result = await rstScope34.wait(() => (generateProfile(name, prompt, fromScene)));

        const chars = getAllCharacters();
        const char = chars.find((c) => c.name === name);
        if (char) {
            updateCharacterProfile(char.id, {
                description: result.description,
                notes: result.notes,
                dynamicTitle: result.dynamicTitle,
                narrativeSummary: result.narrativeSummary,
                source: "auto_generated",
            });

            toastr?.success?.(`${name} profile generated successfully.`);
            const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
        }
    } catch (err) {
        console.error("[RST] Profile generation failed:", err);
    } finally {
        hidePanelLoading();
    }
}

// ─── New Character Dialog ─────────────────────────────────

async function showNewCharacterDialog($pane) {
    const rstScope35 = captureChatScope();

    const name = await rstScope35.wait(() => (Popup.show.input("New character", "Enter character name:")));
    if (!name || !name.trim()) return;

    createCharacter(name.trim());
    selectedCharId = null;
    toastr?.success?.(`New character profile created for ${name.trim()}.`);
    renderLibraryTab($pane);
}

/**
 * Ask the user what to do with a newly detected name.
 * @returns {Promise<true|false|null|string>} true=create (profile ID when requested), false=explicit Ignore,
 *   null=dismissed/cancelled/stale (do not blacklist).
 */
export async function showNewCharacterDetected(name, stillValid = null, options = null) {
    const rstScope36 = captureChatScope();
    const historical = options?.historical === true;
    const detail = historical
        ? `${name} was found actively involved in recent chat history and has no RST profile. Create a blank profile entry?`
        : `${name} was found actively involved in the current scene. Create a blank profile entry?`;

    let result;
    try {
        result = await rstScope36.wait(() => (Popup.show.confirm(
            historical ? "Missed character detected" : "New character detected",
            detail,
            {
                okButton: "Create entry",
                cancelButton: "Ignore",
                allowEscapeClose: true,
            },
        )));
    } catch (error) {
        // A chat switch invalidates the popup's ownership. That is cancellation,
        // not an explicit rejection of the detected character.
        if (error?.code === "RST_STALE_CHAT") return null;
        throw error;
    }

    // Popup.show.confirm() is boolean in current SillyTavern, while older
    // builds/test harnesses may expose POPUP_RESULT.NEGATIVE. Treat both forms
    // as the user's explicit Ignore action.
    if (result === false || result === POPUP_RESULT.NEGATIVE) {
        return false;
    }
    if (result !== true && result !== POPUP_RESULT.AFFIRMATIVE) {
        return null;
    }

    // The confirmation may remain open across a chat switch or pause/resume.
    // Never create the detected profile in a different lifecycle context.
    if (typeof stillValid === "function" && !stillValid()) {
        return null;
    }

    const profiles = getAllCharacters();
    const ownership = buildIdentityRegistry(profiles).lookupKnown(name);
    if (ownership.status === "ambiguous" || (options?.returnProfileId === true && ownership.status !== "unknown")) {
        toastr?.warning?.(`RST could not confirm a unique new identity for ${name}.`, "RST Identity");
        return null;
    }
    const existingIds = new Set(profiles.map((profile) => profile.id));
    const profile = createCharacter(name, { source: "auto_generated", automatic: true });
    if (!profile) {
        toastr?.warning?.(`RST could not create ${name} because the detected identity matches multiple established profiles.`, "RST Identity");
        return null;
    }
    if (!existingIds.has(profile.id)) {
        toastr?.success?.(`New character profile created for ${name}.`);
        const $pane = $("#rst-p-lib");
        reRenderCharacterList($pane);
    }
    return options?.returnProfileId === true ? profile.id : true;
}

// ─── Delete Character ─────────────────────────────────────

async function confirmDeleteCharacter(profile) {
    const rstScope37 = captureChatScope();

    const result = await rstScope37.wait(() => (Popup.show.confirm(
        "Delete character",
        `Are you sure you want to delete ${profile.name}? This cannot be undone.`,
    )));

    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    deleteCharacter(profile.id);
    if (selectedCharId === profile.id) selectedCharId = null;
    toastr?.info?.(`${profile.name} deleted.`);
    const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
}

// ─── Import/Export ────────────────────────────────────────

function downloadExport() {
    const data = exportCharacters();
    const blob = new Blob([data], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const charName = String(getContext()?.name2 || "chat").replace(/[^a-zA-Z0-9 _-]/g, "").trim().replace(/\s+/g, "_") || "chat";
    a.download = `rst-characters-${charName}-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toastr?.success?.("Character data exported.");
}

function triggerImport() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = async (e) => {
    const rstScope38 = captureChatScope();

        const file = e.target.files[0];
        if (!file) return;
        const text = await rstScope38.wait(() => (file.text()));
        const { count, errors } = importCharacters(text);
        if (count >= 0) {
            toastr?.success?.(`${count} characters imported.`);
            if (errors.length > 0) {
                toastr?.warning?.(`${errors.length} entries skipped:\n${errors.join("\n")}`, null, { timeOut: 10000 });
            }
            const $pane = $("#rst-p-lib");
            reRenderCharacterList($pane);
        } else {
            toastr?.error?.(`Failed to import character data.\n${errors.join("\n")}`);
        }
    };
    input.click();
}
