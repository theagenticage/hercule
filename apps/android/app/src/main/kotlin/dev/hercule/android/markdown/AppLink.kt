package dev.hercule.android.markdown

import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/*
 * Internal `hercule://` links, ported from packages/client-core/src/app-link.ts.
 */

/** The URI scheme prefix used for internal links. */
const val APP_LINK_URI_PREFIX = "hercule://"

/** Maximum length of an External Ref (`packages/plugin-host/src/limits.ts`). */
private const val MAX_EXTERNAL_REF_LENGTH = 512

/** The kinds of objects an internal link can target. */
enum class AppLinkKind(val wireName: String, val label: String) {
    Session("session", "Thread"),
    Workflow("workflow", "Workflow"),
    Run("run", "Run"),
    Task("task", "Task"),
    Assistant("assistant", "Assistant"),
    Discussion("discussion", "Discussion"),
    Wiki("wiki", "Wiki"),
    Project("project", "Project"),
    Machine("machine", "Machine"),
    Inbox("inbox", "Inbox"),
    ;

    companion object {
        private val byWireName = entries.associateBy { it.wireName }

        fun fromWireName(name: String): AppLinkKind? = byWireName[name]
    }
}

/** A validated internal link target. */
data class ParsedAppLink(val kind: AppLinkKind, val target: String)

/** Returns the human-readable noun for [kind]. */
fun describeAppLinkKind(kind: AppLinkKind): String = kind.label

/** Returns the fallback display label for an internal link with no explicit label. */
fun describeAppLinkFallback(kind: AppLinkKind, target: String): String =
    if (kind == AppLinkKind.Inbox) target else "${kind.label} · ${target.takeLast(8)}"

/** Checks whether [value] is a canonical lowercase UUIDv7 (`8-4-4-4-12`). */
internal fun isUuidV7(value: String): Boolean {
    if (value.length != 36) return false
    for (index in value.indices) {
        val c = value[index]
        when (index) {
            8, 13, 18, 23 -> if (c != '-') return false
            14 -> if (c != '7') return false
            19 -> if (c != '8' && c != '9' && c != 'a' && c != 'b') return false
            else -> if (c !in '0'..'9' && c !in 'a'..'f') return false
        }
    }
    return true
}

/** Checks whether [value] matches `^[a-z0-9][a-z0-9-]*:[^\s:]+:\S+$` within [MAX_EXTERNAL_REF_LENGTH]. */
private fun isExternalRef(value: String): Boolean {
    if (value.isEmpty() || value.length > MAX_EXTERNAL_REF_LENGTH) return false
    val firstColon = value.indexOf(':')
    if (firstColon <= 0) return false
    val firstChar = value[0]
    if (firstChar !in 'a'..'z' && firstChar !in '0'..'9') return false
    for (i in 1 until firstColon) {
        val c = value[i]
        if (c !in 'a'..'z' && c !in '0'..'9' && c != '-') return false
    }
    val secondColon = value.indexOf(':', firstColon + 1)
    if (secondColon <= firstColon + 1 || secondColon == value.length - 1) return false
    for (i in (firstColon + 1) until secondColon) {
        if (value[i].isWhitespace()) return false
    }
    for (i in (secondColon + 1) until value.length) {
        if (value[i].isWhitespace()) return false
    }
    return true
}

/**
 * Decodes percent-escapes in [raw] like JS `decodeURIComponent` (preserving `+` as literal `+`).
 * Returns null on malformed percent sequences.
 */
private fun decodePercentOnce(raw: String): String? {
    if ('%' !in raw) return raw
    return try {
        // URLDecoder turns '+' into space; protect literal '+' first.
        URLDecoder.decode(raw.replace("+", "%2B"), StandardCharsets.UTF_8.name())
    } catch (_: IllegalArgumentException) {
        null
    }
}

/**
 * Parses [uri] as a `hercule://<kind>/<target>` internal link, mirroring
 * `parseAppLinkUri` in packages/client-core/src/app-link.ts.
 */
fun parseAppLinkUri(uri: String): ParsedAppLink? {
    if (uri.length <= APP_LINK_URI_PREFIX.length) return null
    if (!uri.regionMatches(0, APP_LINK_URI_PREFIX, 0, APP_LINK_URI_PREFIX.length, ignoreCase = true)) {
        return null
    }
    val rest = uri.substring(APP_LINK_URI_PREFIX.length)
    val slash = rest.indexOf('/')
    if (slash <= 0 || slash == rest.length - 1) return null
    val kind = AppLinkKind.fromWireName(rest.substring(0, slash).lowercase()) ?: return null
    val rawTarget = rest.substring(slash + 1)
    if (kind == AppLinkKind.Inbox) {
        val decoded = decodePercentOnce(rawTarget) ?: return null
        return if (isExternalRef(decoded)) ParsedAppLink(AppLinkKind.Inbox, decoded) else null
    }
    return if (isUuidV7(rawTarget)) ParsedAppLink(kind, rawTarget) else null
}

/** Formats [kind] and [target] as a canonical `hercule://<kind>/<target>` URI. */
fun formatAppLinkUri(kind: AppLinkKind, target: String): String {
    if (kind != AppLinkKind.Inbox) return "$APP_LINK_URI_PREFIX${kind.wireName}/$target"
    val encoded = buildString(target.length) {
        for (c in target) {
            val keep = c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c in ":/#._-"
            if (keep) {
                append(c)
            } else {
                append(URLEncoder.encode(c.toString(), StandardCharsets.UTF_8.name()).replace("+", "%20"))
            }
        }
    }
    return "${APP_LINK_URI_PREFIX}inbox/$encoded"
}

/** Formats an internal link as `[label](hercule://<kind>/<target>)`, matching client-core's escaping. */
fun formatAppLink(kind: AppLinkKind, target: String, label: String): String {
    val clean = label.trim().replace(Regex("\\s+"), " ").ifEmpty { describeAppLinkFallback(kind, target) }
    val escaped = buildString(clean.length) {
        for (c in clean) {
            when (c) {
                '$' -> append("&#36;")
                '\\', '[', ']', '<', '>', '*', '_', '`', '~', '&' -> {
                    append('\\')
                    append(c)
                }
                else -> append(c)
            }
        }
    }
    return "[$escaped](${formatAppLinkUri(kind, target)})"
}

private fun isBoundaryWordChar(c: Char): Boolean =
    c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c == '_' || c == '-'

/**
 * Splits [text] into [MarkdownInline.Text] and [MarkdownInline.AppLink] nodes for bare UUIDv7
 * `hercule://<kind>/<id>` URIs. Mirrors `splitBareAppLinks` in client-core.
 */
internal fun splitBareAppLinks(text: String): List<MarkdownInline> {
    if (text.isEmpty()) return emptyList()
    if (!text.contains(APP_LINK_URI_PREFIX, ignoreCase = true)) return listOf(MarkdownInline.Text(text))
    val parts = ArrayList<MarkdownInline>()
    var from = 0
    var pos = 0
    while (pos < text.length) {
        val hit = text.indexOf(APP_LINK_URI_PREFIX, pos, ignoreCase = true)
        if (hit == -1) break
        if (hit > 0 && isBoundaryWordChar(text[hit - 1])) {
            pos = hit + APP_LINK_URI_PREFIX.length
            continue
        }
        val afterPrefix = hit + APP_LINK_URI_PREFIX.length
        val slash = text.indexOf('/', afterPrefix)
        if (slash <= afterPrefix) {
            pos = afterPrefix
            continue
        }
        val kindName = text.substring(afterPrefix, slash).lowercase()
        val kind = AppLinkKind.fromWireName(kindName)
        val idStart = slash + 1
        val idEnd = idStart + 36
        if (kind == null || kind == AppLinkKind.Inbox || idEnd > text.length) {
            pos = afterPrefix
            continue
        }
        if (idEnd < text.length && isBoundaryWordChar(text[idEnd])) {
            pos = afterPrefix
            continue
        }
        val candidateId = text.substring(idStart, idEnd)
        if (!isUuidV7(candidateId)) {
            pos = afterPrefix
            continue
        }
        if (hit > from) parts.add(MarkdownInline.Text(text.substring(from, hit)))
        parts.add(MarkdownInline.AppLink(kind, candidateId, label = null))
        from = idEnd
        pos = idEnd
    }
    if (from == 0) return listOf(MarkdownInline.Text(text))
    if (from < text.length) parts.add(MarkdownInline.Text(text.substring(from)))
    return parts
}
