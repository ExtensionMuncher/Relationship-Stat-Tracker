/** Shared, dependency-free identity normalization for blacklist and character resolution. */
export function normalizeNameForMatch(name) {
    return String(name || "")
        .normalize("NFKD")
        .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
        .normalize("NFKC")
        .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-")
        .replace(/[“”]/g, '"')
        .replace(/[‘’]/g, "'")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[\s"'`*_.,;:!?()[\]{}<>]+|[\s"'`*_.,;:!?()[\]{}<>]+$/g, "")
        .toLowerCase();
}

export function getNameMatchKeys(name) {
    const normalized = normalizeNameForMatch(name);
    if (!normalized) return [];
    const compact = normalized.replace(/[\s._'`-]+/g, "");
    return [...new Set([normalized, compact].filter(Boolean))];
}

export function getNameWordSignature(name) {
    return normalizeNameForMatch(name).split(/\s+/).filter(Boolean).sort().join(" ");
}

export function getNameTokens(name) {
    return normalizeNameForMatch(name).split(/[\s._'`-]+/).filter(Boolean);
}

/** The same lexical representation used by Sidecar's narrative name matcher. */
export function identitySearchText(value) {
    return normalizeNameForMatch(value).replace(/[^\p{L}\p{N}'-]+/gu, " ").replace(/\s+/g, " ").trim();
}

export const IDENTITY_SUFFIX_FORMS = "san|sama|kun|chan|dono|sensei|senpai|sempai|kohai|kouhai|hakase|taicho|taichou|fukutaicho|fukutaichou";
const IDENTITY_SUFFIX = new RegExp(`(?:[- ](?:${IDENTITY_SUFFIX_FORMS}))$`, "i");
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u;
function ownershipKeys(value) {
    const text = identitySearchText(value);
    if (!text) return [];
    const base = text.replace(IDENTITY_SUFFIX, "");
    return [...new Set([...getNameMatchKeys(value), ...getNameMatchKeys(text), ...getNameMatchKeys(base)])];
}

/** Immutable identity-only snapshot. Stats, notes, etc. do not invalidate it. */
export function identityFingerprint(profiles) {
    return JSON.stringify(profiles.map(p => [String(p.id), String(p.name || ""),
        (Array.isArray(p.nameAliases) ? p.nameAliases : []).map(a => String(a || "")).sort()])
        .sort((a,b) => a[0].localeCompare(b[0])));
}

/**
 * Ownership is a property of the whole library, never of the current roster or
 * the model's selected candidates. Include ineligible forms as collision owners;
 * callers can separately decide which forms may serve as positive evidence.
 * Aliases are not split into new evidence forms. Canonical tokens are registered
 * even if a caller excludes them from positive evidence.
 */
export function buildIdentityRegistry(profiles) {
    const owners = new Map(), forms = new Map(), byId = new Map(), fullForms = new Map();
    for (const p of profiles) {
        const entries = [p.name, ...identitySearchText(p.name).split(/\s+/),
            ...(Array.isArray(p.nameAliases) ? p.nameAliases : [])];
        fullForms.set(p.id, [p.name, ...(Array.isArray(p.nameAliases) ? p.nameAliases : [])].map(normalizeNameForMatch).filter(Boolean));
        const variants = [...new Set(entries.map(normalizeNameForMatch).filter(Boolean))];
        byId.set(p.id, variants);
        for (const variant of variants) {
            const text = identitySearchText(variant);
            if (!text) continue;
            if (!forms.has(text)) forms.set(text, new Set());
            forms.get(text).add(p.id);
            for (const key of ownershipKeys(variant)) {
                if (!owners.has(key)) owners.set(key, new Set());
                owners.get(key).add(p.id);
            }
        }
    }
    const ownersFor = value => new Set(ownershipKeys(value).flatMap(key => [...(owners.get(key) || [])]));
    const isUniqueFor = (value, id) => { const found = ownersFor(value); return found.size === 1 && found.has(id); };
    const lookup = value => {
        const ids = ownersFor(value);
        if (ids.size) return { status: ids.size === 1 ? "unique" : "ambiguous", ids: [...ids] };
        return { status: "unknown", ids: [] };
    };
    // Discovery can encounter reordered, decorated or expanded names. A possible
    // established identity must not be promoted as a new profile just because
    // an exact match is absent. These weaker matches are never actor evidence.
    const lookupKnown = value => {
        const exact = lookup(value);
        if (exact.status !== "unknown") return exact;
        const tokens = getNameTokens(value);
        const sig = [...tokens].sort().join(" ");
        if (!sig) return exact;
        const prefix = /^(?:sensei|senpai|sempai|hakase|mr|mrs|ms|miss|dr|prof|professor|lord|lady|sir|dame|oyabun|captain|commander|chief|lieutenant|taicho|taichou|fukutaicho|fukutaichou)$/;
        const suffix = new RegExp(`^(?:${IDENTITY_SUFFIX_FORMS})$`);
        const core = list => { const a = [...list]; while(a.length>1 && prefix.test(a[0])) a.shift(); while(a.length>1 && suffix.test(a.at(-1))) a.pop(); return a; };
        const coreTokens = core(tokens);
        const decorated = coreTokens.length !== tokens.length;
        const matches = new Set();
        for (const [id, variants] of fullForms) {
            if (variants.some(variant => {
                const v = getNameTokens(variant), vc = core(v);
                return [...v].sort().join(" ") === sig ||
                    (v.length === 1 && tokens.includes(v[0])) ||
                    (tokens.length === 1 && v.includes(tokens[0])) ||
                    (decorated && (coreTokens.length === 1 ? vc.includes(coreTokens[0]) :
                        [...vc].sort().join(" ") === [...coreTokens].sort().join(" ")));
            })) matches.add(id);
        }
        return { status: matches.size === 0 ? "unknown" : matches.size === 1 ? "unique" : "ambiguous", ids: [...matches] };
    };
    const ownershipSnapshot = ids => JSON.stringify([...byId].filter(([id]) => !ids || ids.has(id))
        .sort(([a],[b]) => String(a).localeCompare(String(b))).map(([id,variants]) => [id,
            [...variants].sort().map(v => [v,[...ownersFor(v)].sort()])]));
    // Resolve *lexical* overlap, not narrative meaning: a short form inside a
    // longer registered name must not identify the short form's other owner.
    let patterns;
    const getPatterns = () => patterns ||= [...forms.keys()].map(text => {
        const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+");
        // Complete the recognized name with one shared decoration grammar.
        const decoration = `(?:(?:'s|[- ](?:${IDENTITY_SUFFIX_FORMS}))(?=\\s|$))?`;
        return [text, CJK.test(text) ? new RegExp(`${escaped}${decoration}`, "gu") :
            new RegExp(`(?:^|\\s)(${escaped})${decoration}(?=\\s|$)`, "gi")];
    });
    const matchCache = new Map();
    const matches = value => {
        const text = identitySearchText(value);
        if (matchCache.has(text)) return matchCache.get(text);
        const spans = [];
        for (const [form, pattern] of getPatterns()) {
            pattern.lastIndex = 0;
            for (const m of text.matchAll(pattern)) {
                const leading = /^\s/.test(m[0]) ? 1 : 0;
                spans.push({form, start:m.index+leading, end:m.index+m[0].length, owners:ownersFor(form)});
            }
        }
        const visible = spans.filter(s => !spans.some(t => t !== s && t.start <= s.start && t.end >= s.end &&
            (t.start < s.start || t.end > s.end) && [...t.owners].some(id => !s.owners.has(id))));
        const result = visible;
        if (matchCache.size >= 256) matchCache.clear();
        matchCache.set(text,result);
        return result;
    };
    // Classify identity-only evidence using the very same lexical spans as
    // ownership matching, not a second bare-name comparison. Separators and
    // conjunctions between names do not constitute an event.
    const analyzeEvidence = value => {
        const text = identitySearchText(value);
        const spans = matches(value);
        const covered = Array(text.length).fill(false);
        for (const span of spans) covered.fill(true, span.start, span.end);
        const residual = Array.from({length:text.length}, (_, i) => covered[i] ? " " : text[i]).join("");
        const hasNonIdentityContent = Boolean(residual.replace(/\b(?:and|or)\b/g, " ").replace(/[^\p{L}\p{N}]/gu, ""));
        const identityOnly = spans.length > 0 && !hasNonIdentityContent;
        return { identityOnly, hasNonIdentityContent, owners: new Set(spans.flatMap(span => [...span.owners])), residual: residual.trim() };
    };
    const matchForms = (value, id, variants = byId.get(id) || [], range = null) => {
        // The normalized prefix bounds preserve lexical ownership across an
        // exact excerpt/segment boundary, even when it starts mid-name.
        const start = range ? identitySearchText(String(value).slice(0,range.start)).length : 0;
        const end = range ? identitySearchText(String(value).slice(0,range.end)).length : Infinity;
        const visible = new Set(matches(value).filter(s => s.owners.size === 1 && s.owners.has(id) && s.start >= start &&
            s.start + s.form.length <= end).map(s => s.form));
        return variants.filter(v => visible.has(identitySearchText(v)) && isUniqueFor(v,id));
    };
    const referenceOwners = (value, range) => {
        const start = identitySearchText(String(value).slice(0,range.start)).length;
        const end = identitySearchText(String(value).slice(0,range.end)).length;
        return new Set(matches(value).filter(s => s.start >= start && s.end <= end).flatMap(s => [...s.owners]));
    };
    const hasAmbiguousReference = (value,id) => matches(value).some(span => span.owners.size > 1 && span.owners.has(id));
    return { ownersFor, isUniqueFor, lookup, lookupKnown, matchForms, analyzeEvidence, referenceOwners, hasAmbiguousReference, ownershipSnapshot, fingerprint: identityFingerprint(profiles) };
}
